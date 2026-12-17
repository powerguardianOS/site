import { getSessionInfo, hashId } from '@/app/lib/session';
import { clientInfo } from '@/app/lib/client-info';
import { sendEmail } from '@/app/lib/email';
import { rateLimited } from '@/app/lib/ratelimit';
import { codeAttemptsExceeded } from '@/app/lib/mfa';

export function requestCookie(request: Request, name: string): string {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) { try { return decodeURIComponent(v.join('=')); } catch { return ''; } }
  }
  return '';
}

// Guard for customer API routes: a signed-in session, plus for anything that
// changes state a JSON content-type and a same-origin Origin (like adminGuard).
export async function ownerGuard(request: Request): Promise<{ email: string; sessionId: string; sessionH: string } | Response> {
  // From the request itself (what cookies() returns inside a route handler; testable without a Next request scope).
  const sessionId = requestCookie(request, 'pg_session');
  const info = sessionId ? await getSessionInfo(sessionId, Date.now(), clientInfo(request)) : null;
  const email = info?.email ?? null;
  if (!email) return Response.json({ error: 'unauthorized' }, { status: 401 });
  if (request.method !== 'GET') {
    if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      return Response.json({ error: 'application/json required' }, { status: 415 });
    }
    let sameOrigin = false;
    try { sameOrigin = new URL(request.headers.get('origin') ?? '').host === new URL(request.url).host; } catch { /* missing or garbled: refused */ }
    if (!sameOrigin) {
      return Response.json({ error: 'cross-origin request refused' }, { status: 403 });
    }
  }
  return { email: email.toLowerCase(), sessionId, sessionH: info?.h ?? '' };
}

// ---- re-confirmation: sensitive actions need a fresh e-mail code on top of the session

import { kvGet as kvGetChecked, kvPut as kvPutChecked, kvDel as kvDelChecked, kvClaim, kvTake } from '@/app/lib/kv';
// a failed read counts as "no code / not confirmed" (fail closed), a failed delete never blocks
const kvGet = (k: string) => kvGetChecked(k).catch(() => null);
const kvPut = (k: string, v: string, ttl: number) => kvPutChecked(k, v, ttl);
const kvDel = (k: string) => kvDelChecked(k).catch(() => {});
// SEC-15: keyed on the session's hash (as session:h:), never the cookie itself: storage must not hold a usable id.
const okKey = async (sessionId: string) => `reconfirm:ok:${await hashId(sessionId)}`;

export const RECONFIRM_TRIES = 5;
const RECONFIRM_TTL_S = 600;
const codeKey = (email: string) => `reconfirm:code:${email}`;

export async function sendReconfirmCode(email: string): Promise<void> {
  const buf = new Uint32Array(4);
  crypto.getRandomValues(buf);
  const code = String(100000 + (buf[0] % 900000));
  const id = [...buf.subarray(1)].map((x) => x.toString(16).padStart(8, '0')).join(''); // this code's own try slots
  await kvPut(codeKey(email), JSON.stringify({ code, id }), RECONFIRM_TTL_S);
  await sendEmail(email, 'Confirm this action', `Your confirmation code is: ${code}\n\nIt is valid for 10 minutes. If you did not start this, do not enter it and contact us right away.\n\n— PowerGuardian`, { code });
}

// Every try first claims one of the code's RECONFIRM_TRIES slots (kvClaim: one claimer per slot; on D1 atomic), so
// parallel requests cannot each read "0 tries" and guess on (a counter in the record let 200 parallel guesses through).
// No slot left: the code is gone ('too_many', nothing was compared). The right code is taken once (kvTake).
async function claimTry(email: string, id: string): Promise<boolean> {
  for (let i = 0; i < RECONFIRM_TRIES; i++) {
    if (await kvClaim(`reconfirm:try:${email}:${id}:${i}`, RECONFIRM_TTL_S).catch(() => false)) return true;
  }
  return false;
}

export type ReconfirmResult = 'ok' | 'wrong' | 'too_many';
export async function verifyReconfirmCode(email: string, sessionId: string, code: unknown): Promise<ReconfirmResult> {
  const raw = await kvGet(codeKey(email));
  if (!raw || typeof code !== 'string') return 'wrong';
  let rec: { code?: unknown; id?: unknown };
  try { rec = JSON.parse(raw); } catch { return 'wrong'; }
  if (typeof rec.code !== 'string' || typeof rec.id !== 'string') return 'wrong'; // a code from before slots: ask a new one
  if (!(await claimTry(email, rec.id))) { await kvDel(codeKey(email)); return 'too_many'; }
  if (rec.code !== code.trim()) return 'wrong';
  if (!(await kvTake(codeKey(email)).catch(() => false))) return 'wrong';
  await kvPut(await okKey(sessionId), '1', RECONFIRM_TTL_S);
  return 'ok';
}

// ---- one check for every mailed-code form (the step-up with two-step off, the site actions' re-confirmation)
export type CodeRefusal = { ok: false; status: number; error: string; message: string };
const refusal = (status: number, error: string, message: string): CodeRefusal => ({ ok: false, status, error, message });
const TOO_MANY = 'Too many tries. Wait 15 minutes and try again.';
const UNAVAILABLE = 'Not available right now. Try again in a minute.';

// Per IP (30 per 15 minutes): one place guessing at many accounts' codes. Fails closed.
export async function codeIpRefused(ip: string): Promise<CodeRefusal | null> {
  try { return (await rateLimited(`code:verify:ip:${ip}`, 30, 900, true)) ? refusal(429, 'too_many', TOO_MANY) : null; }
  catch { return refusal(503, 'unavailable', UNAVAILABLE); }
}

// The mailed code: the per-IP limit, the account's code limit (10 per 15 minutes, shared with the app and recovery
// codes), then the code itself (5 tries per code, verifyReconfirmCode). On success this session is re-confirmed.
export async function verifyMailedCode(email: string, sessionId: string, code: unknown, ip: string): Promise<{ ok: true } | CodeRefusal> {
  const byIp = await codeIpRefused(ip);
  if (byIp) return byIp;
  try {
    if (await codeAttemptsExceeded(email)) return refusal(429, 'too_many', TOO_MANY);
  } catch {
    return refusal(503, 'unavailable', UNAVAILABLE);
  }
  const r = await verifyReconfirmCode(email, sessionId, code);
  if (r === 'too_many') return refusal(429, 'too_many', 'Too many tries with this code. Ask for a new one.');
  return r === 'ok' ? { ok: true } : refusal(401, 'invalid_code', 'That code is wrong or has expired.');
}

export async function isReconfirmed(sessionId: string): Promise<boolean> {
  return (await kvGet(await okKey(sessionId))) === '1';
}
