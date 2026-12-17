export const runtime = 'edge';

// PASSKEYS-1: passwordless sign-in, step 2. POST { credential } (same origin, JSON, from the browser that got the
// challenge). A verified passkey (user verification required) is both factors: the session gets mfa:true and the
// browser goes on like after the e-mail link (a controller's sign-in, a site switch, or the account).
// Limits: 20 tries per IP, checked before anything else is read. Per account: 10 refused passkeys per 15 minutes, in a
// bucket of its own (not the code limit), counted only for a request that held a valid challenge of this browser — a
// credential id alone (it is not secret) can never lock an owner out of a passkey sign-in or their codes.
// CLOUD-AUTH: /login's visible "Use your passkey" and the e-mail field's autofill both come here (any account's passkey).
import { NextRequest, NextResponse } from 'next/server';
import { sameOrigin } from '@/app/lib/page-html';
import { rateLimited, limitReached, clientIp } from '@/app/lib/ratelimit';
import { finishAssertion, ownerOfAssertion, PK_COOKIE, PK_PATH } from '@/app/lib/passkeys';
import { WebAuthnError } from '@/app/lib/webauthn';
import { withSession, signInTarget, clearSignInNext } from '@/app/lib/signin-step';
import { logAudit } from '@/app/lib/audit';
import { activityCtx } from '@/app/lib/client-info';

const PK_REFUSED_MAX = 10, PK_REFUSED_WINDOW_S = 900;
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const clearCookie = (res: NextResponse) => { res.cookies.set(PK_COOKIE, '', { httpOnly: true, secure: true, sameSite: 'strict', path: PK_PATH, maxAge: 0 }); return res; };

export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) return json({ ok: false, error: 'origin' }, 403);
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return json({ ok: false, error: 'json' }, 415);
  try {
    if (await rateLimited(`pk:verify:ip:${clientIp(request)}`, 20, 900, true)) return json({ ok: false, error: 'too_many' }, 429);
  } catch {
    return json({ ok: false, error: 'unavailable' }, 503);
  }
  const body = (await request.json().catch(() => null)) as { credential?: unknown } | null;
  const cred = (body?.credential && typeof body.credential === 'object' ? body.credential : {}) as never;
  const bind = request.cookies.get(PK_COOKIE)?.value ?? '';
  if (!/^[0-9a-f]{64}$/.test(bind)) return clearCookie(json({ ok: false, error: 'expired' }, 401)); // no challenge of this browser
  const owner = await ownerOfAssertion(cred);
  const bucket = `pk:refused:${owner}`;
  try {
    if (owner && await limitReached(bucket, PK_REFUSED_MAX, PK_REFUSED_WINDOW_S)) return json({ ok: false, error: 'too_many' }, 429);
  } catch {
    return json({ ok: false, error: 'unavailable' }, 503);
  }
  try {
    const r = await finishAssertion('signin', 'cookie:' + bind, cred);
    await logAudit({ actor: r.email, role: 'owner', action: 'signin.passkey', email: r.email, detail: r.name });
    const target = signInTarget(request);
    const res = await withSession(json({ ok: true, next: target }), r.email, true, request, { method: 'passkey' });
    clearSignInNext(request, res);
    return clearCookie(res);
  } catch (e) {
    const code = e instanceof WebAuthnError ? e.code : 'error';
    // Counted (and shown in the owner's activity) only past the challenge, which was this browser's and is now used up:
    // a refused passkey, not a stray credential id.
    if (owner && code !== 'challenge' && code !== 'client_data') {
      await rateLimited(bucket, PK_REFUSED_MAX, PK_REFUSED_WINDOW_S);
      await logAudit({ actor: owner, role: 'owner', action: 'signin.passkey_refused', email: owner, detail: code, ...activityCtx(request) });
    }
    const error = code === 'unknown_credential' ? 'unknown' : code === 'challenge' ? 'expired' : 'failed';
    return clearCookie(json({ ok: false, error }, 401));
  }
}
