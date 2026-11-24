export const runtime = 'edge';

// CLOUD-AUTH: sign in with e-mail + password (app/lib/password.ts). POST { email, password } (same origin, JSON).
//   right → { ok, next }: the two-step page when the account has (or must set up) two-step sign-in, else straight on
//           (a controller's sign-in, a site switch, or the account), with the same cookies as after the e-mail link.
//   wrong → 401 { ok: false, error: 'wrong' } — the same answer, after the same work, for a wrong password, an account
//           without a password and an address that has no account. The bookkeeping of a refusal runs after the answer.
//   503   → { ok: false, error: 'unavailable' } only when PASSWORD_PEPPER is missing (logged; the same for everyone).
//           A hash whose pepper key id is no longer configured is logged and refused like a wrong password (401).
// A hash made with PASSWORD_PEPPER_PREVIOUS (or an older setting) is re-hashed with the current pepper on success.
// An empty password never comes here: /login sends the e-mail link instead.
import { NextRequest, NextResponse } from 'next/server';
import { sameOrigin } from '@/app/lib/page-html';
import { clientIp } from '@/app/lib/ratelimit';
import { EMAIL_RE } from '@/app/lib/signin';
import { getAccount } from '@/app/lib/accounts';
import { getPassword, rehashIfUnchanged, checkPassword, passwordTriesExceeded, countFailure, PepperMissing, logPepperMissing, PW_MAX } from '@/app/lib/password';
import { afterLinkConfirmed, signInTarget, clearSignInNext } from '@/app/lib/signin-step';
import { logAudit } from '@/app/lib/audit';
import { activityCtx } from '@/app/lib/client-info';
import { later } from '@/app/lib/defer';

const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) return json({ ok: false, error: 'origin' }, 403);
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return json({ ok: false, error: 'json' }, 415);
  const body = (await request.json().catch(() => null)) as { email?: unknown; password?: unknown } | null;
  const raw = typeof body?.email === 'string' ? body.email.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!EMAIL_RE.test(raw) || raw.length > 320 || !password || [...password].length > PW_MAX) return json({ ok: false, error: 'invalid' }, 400);
  const email = raw.toLowerCase();

  try {
    if (await passwordTriesExceeded(clientIp(request), email)) return json({ ok: false, error: 'too_many' }, 429);
  } catch {
    return json({ ok: false, error: 'unavailable' }, 503);
  }

  const rec = await getPassword(email);
  let check: { ok: boolean; rehash: boolean };
  try {
    check = await checkPassword(rec, password);
  } catch (e) {
    if (!(e instanceof PepperMissing)) throw e;
    logPepperMissing(e); // fail closed and say so: never a silent "wrong password"
    return json({ ok: false, error: 'unavailable' }, 503);
  }
  if (!check.ok) {
    await countFailure().catch(() => {}); // the global limit counts failures only (the same write for every refusal)
    const ctx = activityCtx(request);
    await later(async () => {
      if (await getAccount(email)) await logAudit({ actor: email, role: 'owner', action: 'signin.password_refused', email, ...ctx });
    });
    return json({ ok: false, error: 'wrong' }, 401);
  }

  if (check.rehash) await rehashIfUnchanged(email, password, rec!).catch(() => false); // current pepper / setting, never over a newer password
  await logAudit({ actor: email, role: 'owner', action: 'signin.password', email, ...activityCtx(request) });
  const step = await afterLinkConfirmed(request, email, signInTarget(request), 'password');
  const loc = new URL(step.headers.get('location') ?? '/account', request.url);
  const out = json({ ok: true, next: loc.pathname + loc.search });
  clearSignInNext(request, out); // first: cookies.set rewrites the Set-Cookie headers appended before it
  for (const c of step.headers.getSetCookie()) out.headers.append('Set-Cookie', c);
  return out;
}
