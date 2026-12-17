// CLOUD-MFA: the step between "the sign-in link was confirmed" and "the session exists". When the account has two-step
// sign-in (or must set it up because it manages sites), no session is made yet: a pending sign-in (KV, 10 minutes,
// 5 code tries) is kept under a random id in an HttpOnly cookie that only /login/mfa receives.
import { NextResponse, type NextRequest } from 'next/server';
import { kvGet, kvPut, kvDel } from '@/app/lib/kv';
import { createSession, deleteSession, type SignInMethod, type SecondStep } from '@/app/lib/session';
import { getAccount } from '@/app/lib/accounts';
import { logAudit } from '@/app/lib/audit';
import { clientInfo, activityCtx } from '@/app/lib/client-info';
import { mfaRequired, newSecret, sealSecret } from '@/app/lib/mfa';
import { twoStep } from '@/app/lib/passkeys';
import { REOPEN_NEXT_COOKIE, reopenTarget } from '@/app/lib/console-reopen';
import { OPEN_PAGE_COOKIE, openTarget } from '@/app/lib/console-switch';
import { startedBeforeEpoch } from '@/app/lib/signin-code';

export const STEP_COOKIE = 'pg_signin';
export const STEP_PATH = '/login/mfa';
export const STEP_TTL_S = 600;
export const STEP_MAX_TRIES = 5;

export type PendingSignIn = {
  email: string;
  next: string;                 // where the browser goes afterwards (/account or the SSO authorize page)
  mode: 'verify' | 'setup';
  method?: SignInMethod;        // SESSIONS-1: how the first step was done (mail link or 6-digit mail code)
  setup_secret?: string;        // sealed new secret (setup mode)
  mail?: { h: string; exp: number; sent: number }; // CLOUD-AUTH: a mailed code as the second step (only after a password)
  mail_ok?: boolean;            // CLOUD-AUTH review: setup after a password — the mailbox was proven first (see /login/mfa)
  tries: number;
  exp: number;
};

function randomHex(bytes: number): string {
  const a = new Uint8Array(bytes); crypto.getRandomValues(a);
  return Array.from(a).map((b) => b.toString(16).padStart(2, '0')).join('');
}

const stepKey = (id: string) => `signin:step:${id}`;

export function stepCookieValue(request: Request): string {
  const raw = request.headers.get('cookie') ?? '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === STEP_COOKIE) return v.join('=');
  }
  return '';
}

export async function getPending(id: string): Promise<PendingSignIn | null> {
  if (!/^[0-9a-f]{64}$/.test(id)) return null;
  const raw = await kvGet(stepKey(id));
  if (!raw) return null;
  let p: PendingSignIn;
  try { p = JSON.parse(raw) as PendingSignIn; } catch { return null; }
  if (!(p.exp > Date.now())) return null;
  // CLOUD-AUTH review: a two-step page started before the account's last password change is over
  if (await startedBeforeEpoch(p.email, p.exp - STEP_TTL_S * 1000)) { await kvDel(stepKey(id)); return null; }
  return p;
}
export const savePending = (id: string, p: PendingSignIn) => kvPut(stepKey(id), JSON.stringify(p), STEP_TTL_S);
export const dropPending = (id: string) => kvDel(stepKey(id));

const cookieOpts = { httpOnly: true, secure: true, sameSite: 'lax' as const, path: STEP_PATH };

// Where a confirmed sign-in goes on to: back to a controller's CLOUD-SSO request (pg_sso_next), on to a site switch
// ticket (pg_open_next, AUTO-SSO; with the page to open there, pg_open_page, RELOGIN-KEEP), back to a refreshed console page (pg_reopen_next, REOPEN), else the account. The cookies only ever point at those pages; each checks in full.
export function signInTarget(request: NextRequest): string {
  const ssoNext = request.cookies.get('pg_sso_next')?.value ?? '';
  const openNext = request.cookies.get('pg_open_next')?.value ?? '';
  if (ssoNext) return '/sso/authorize?' + new URLSearchParams(ssoNext).toString();
  const open = openTarget(openNext, request.cookies.get(OPEN_PAGE_COOKIE)?.value ?? '');
  if (open) return open;
  // REOPEN: back to the console page that was refreshed after its console token expired (app/console/reopen)
  const reopen = reopenTarget(request.cookies.get(REOPEN_NEXT_COOKIE)?.value ?? '');
  if (reopen) return reopen;
  return '/account';
}
export function clearSignInNext(request: NextRequest, res: NextResponse): void {
  for (const n of ['pg_sso_next', 'pg_open_next', OPEN_PAGE_COOKIE, REOPEN_NEXT_COOKIE]) {
    if (request.cookies.get(n)?.value) res.cookies.set(n, '', { httpOnly: true, secure: true, sameSite: 'lax', maxAge: 0, path: '/' });
  }
}

export const methodLabel = (method: SignInMethod | undefined, via?: SecondStep) =>
  method === 'passkey' ? 'Passkey'
    : `${method === 'password' ? 'Password' : method === 'code' ? 'Email code' : 'Email link'}${via === 'totp' ? ' + authenticator' : via === 'recovery' ? ' + recovery code' : via === 'passkey' ? ' + passkey' : via === 'email' ? ' + email code' : ''}`;

// Sets pg_session and the security headers on a response that ends a sign-in. SESSIONS-1: the session notes the browser,
// place and sign-in method, and the account's activity gets "Signed in".
// Only for an account that exists, before and after the session is made: an account deleted while this sign-in ran
// (a passkey sign-in during "Delete account") never keeps a session — deleted here, or by the removal's last step.
// NoAccountError: callers drop what is pending, write nothing to the activity (it went with the account) and send the
// browser to /login?error=gone (goneToLogin).
export class NoAccountError extends Error { constructor() { super('no account'); } }
export const GONE_PATH = '/login?error=gone';
export const goneToLogin = (request: Request) => {
  const res = NextResponse.redirect(new URL(GONE_PATH, request.url), 303);
  res.cookies.set(STEP_COOKIE, '', { ...cookieOpts, maxAge: 0 });
  res.headers.set('Cache-Control', 'no-store');
  return res;
};
export async function withSession(res: NextResponse, email: string, mfa: boolean, request?: Request,
  how: { method?: SignInMethod; via?: SecondStep } = {}): Promise<NextResponse> {
  if (!(await getAccount(email))) throw new NoAccountError();
  const cookie = await createSession(email, { mfa, method: how.method ?? 'link', via: how.via, client: clientInfo(request) });
  if (!(await getAccount(email))) { await deleteSession(cookie); throw new NoAccountError(); }
  await logAudit({ actor: email.toLowerCase(), role: 'owner', action: 'auth.signin', email: email.toLowerCase(), detail: methodLabel(how.method ?? 'link', how.via), ...activityCtx(request) });
  res.cookies.set('pg_session', cookie, { httpOnly: true, secure: true, sameSite: 'lax', maxAge: 86400, path: '/' });
  res.cookies.set(STEP_COOKIE, '', { ...cookieOpts, maxAge: 0 });
  res.headers.set('Cache-Control', 'no-store');
  return res;
}

// After the first step (the sign-in link or mail code, CLOUD-AUTH: or the password): straight in, or on to the two-step page.
// An account deleted after the first step was proven: /login?error=gone, nothing pending.
export async function afterLinkConfirmed(request: Request, email: string, next: string, method: SignInMethod = 'link'): Promise<NextResponse> {
  if (!(await getAccount(email))) return goneToLogin(request);
  // PASSKEYS-1: the authenticator app or a passkey (either one is the second step).
  const ts = await twoStep(email);
  const mode: PendingSignIn['mode'] | null = ts.on ? 'verify' : (await mfaRequired(email)) ? 'setup' : null;
  if (!mode) {
    try {
      return await withSession(NextResponse.redirect(new URL(next, request.url), 303), email, false, request, { method });
    } catch (e) {
      if (e instanceof NoAccountError) return goneToLogin(request);
      throw e;
    }
  }
  const id = randomHex(32);
  await savePending(id, {
    email, next, mode, method, tries: 0, exp: Date.now() + STEP_TTL_S * 1000,
    ...(mode === 'setup' ? { setup_secret: await sealSecret(email, newSecret()) } : {}),
  });
  const res = NextResponse.redirect(new URL(STEP_PATH, request.url), 303);
  res.cookies.set(STEP_COOKIE, id, { ...cookieOpts, maxAge: STEP_TTL_S });
  res.headers.set('Cache-Control', 'no-store');
  return res;
}
