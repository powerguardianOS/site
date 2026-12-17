export const runtime = 'edge';

// CLOUD-MFA: the "Two-step sign-in" card on the account page.
//   GET                                   → { enabled, since, recovery_left, required }
//   POST { action: 'start' }              → { key, otpauth, qr_svg }  (new secret, kept 10 minutes for this account)
//                                           B2: start and confirm need a fresh step-up first (app/lib/step-up.ts)
//   POST { action: 'confirm', code }      → { enabled: true, recovery_codes }  (shown once)
//   POST { action: 'remove', code }       → { enabled: false }       (needs a current code or a recovery code)
//   POST { action: 'recovery', code }     → { recovery_codes }       (new set; the old ones stop working)
// PASSKEYS-1: 'remove' and 'recovery' also take { credential } (a passkey of this account, confirm challenge from
// /api/account/passkeys). Removing the app keeps the recovery codes while the account still has a passkey.
// Signed-in owner only, JSON + same-origin (ownerGuard). Code attempts share the sign-in limit (10 per 15 minutes).
import { ownerGuard } from '@/app/lib/owner';
import { kvGet, kvPut, kvDel } from '@/app/lib/kv';
import { markSessionMfa } from '@/app/lib/session';
import { twoStep, confirmFresh } from '@/app/lib/passkeys';
import { logAudit } from '@/app/lib/audit';
import { activityCtx } from '@/app/lib/client-info';
import { hasStepUp, takeStepUp, STEP_UP_REQUIRED } from '@/app/lib/step-up';
import { securityMail } from '@/app/lib/security-mail';
import {
  getMfa, saveMfa, deleteMfa, enableMfa, regenerateRecovery, mfaRequired, codeAttemptsExceeded, matchTotp, cleanCode,
  newSecret, sealSecret, openSecret, base32, otpauthUri, qrSvg, groupKey,
} from '@/app/lib/mfa';

const setupKey = (email: string) => `mfa:setup:${email}`;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const wrong = (message = 'That code did not work. Try the newest code from your app.') => json({ error: 'invalid_code', message }, 401);

export async function GET(request: Request) {
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  const [rec, ts] = await Promise.all([getMfa(who.email), twoStep(who.email)]);
  return json({
    enabled: !!rec?.totp,
    passkeys: ts.passkeys,
    since: rec?.created_at ?? null,
    recovery_left: rec && ts.on ? rec.recovery.length : 0,
    required: await mfaRequired(who.email),
  });
}

export async function POST(request: Request) {
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  const body = (await request.json().catch(() => null)) as { action?: unknown; code?: unknown; credential?: unknown } | null;
  const action = body?.action;

  if (action === 'start') {
    if ((await getMfa(who.email))?.totp) return json({ error: 'already_on', message: 'Two-step sign-in is already on.' }, 409);
    if (!(await hasStepUp(who.sessionId))) return json(STEP_UP_REQUIRED, 403);
    const secret = newSecret();
    await kvPut(setupKey(who.email), await sealSecret(who.email, secret), 600);
    const key = base32(secret);
    const uri = otpauthUri(who.email, key);
    return json({ key: groupKey(key), otpauth: uri, qr_svg: qrSvg(uri, 184) });
  }

  if (action !== 'confirm' && action !== 'remove' && action !== 'recovery') return json({ error: 'unknown_action' }, 400);
  // SESSIONS-1: these land in the owner's activity list
  const log = (a: string) => logAudit({ actor: who.email, role: 'owner', action: a, email: who.email, ...activityCtx(request) });

  if (action === 'confirm') {
    if (!(await hasStepUp(who.sessionId))) return json(STEP_UP_REQUIRED, 403);
    try {
      if (await codeAttemptsExceeded(who.email)) return json({ error: 'too_many', message: 'Too many tries. Wait 15 minutes and try again.' }, 429);
    } catch {
      return json({ error: 'unavailable', message: 'Not available right now. Try again in a minute.' }, 503);
    }
    const sealed = await kvGet(setupKey(who.email));
    const secret = sealed ? await openSecret(who.email, sealed) : null;
    if (!secret) return json({ error: 'setup_expired', message: 'This setup took too long. Start again.' }, 410);
    // A wrong code keeps the step-up; a right one uses it up in one step (takeStepUp) before the app is turned on.
    if ((await matchTotp(secret, cleanCode(body?.code), Date.now())) === null) { await log('auth.mfa_failed'); return wrong(); }
    if (!(await takeStepUp(who.sessionId))) return json(STEP_UP_REQUIRED, 403);
    const codes = await enableMfa(who.email, secret, String(body?.code ?? ''));
    if (!codes) { await log('auth.mfa_failed'); return wrong(); }
    await kvDel(setupKey(who.email));
    await markSessionMfa(who.sessionId); // they just proved the app: this session counts as two-step
    await log('mfa.on');
    await securityMail(who.email, 'totp.on', activityCtx(request));
    return json({ enabled: true, recovery_codes: codes });
  }

  const before = await twoStep(who.email);
  if (action === 'remove' ? !before.totp : !before.on) return json({ error: 'not_on', message: 'Two-step sign-in is off.' }, 409);
  // CLOUD-AUTH review: an account that manages sites never turns two-step off (the app may go while a passkey stays).
  if (action === 'remove' && before.passkeys === 0 && await mfaRequired(who.email)) {
    return json({ error: 'required', message: 'Your account manages sites, so two-step sign-in stays on. Add a passkey first if you want to remove the app.' }, 409);
  }
  const ok = await confirmFresh(who.email, who.sessionId, body);
  if (!ok.ok) {
    if (ok.error === 'invalid_code') await log('auth.mfa_failed');
    return json({ error: ok.error, message: ok.message }, ok.status);
  }
  if (action === 'remove') {
    const rec = await getMfa(who.email);
    if ((await twoStep(who.email)).passkeys > 0) { if (rec) await saveMfa(who.email, { ...rec, totp: '', last_step: 0 }); await log('mfa.app_off'); }
    else { await deleteMfa(who.email); await log('mfa.off'); }
    await securityMail(who.email, 'totp.off', activityCtx(request));
    return json({ enabled: false });
  }
  const codes = await regenerateRecovery(who.email);
  await log('mfa.recovery');
  await securityMail(who.email, 'recovery.new', activityCtx(request));
  return json({ recovery_codes: codes });
}
