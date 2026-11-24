export const runtime = 'edge';

// CLOUD-AUTH: the optional password, on the account page ("Password" line). Signed-in owner, JSON + same origin
// (ownerGuard); always the session's own account.
//   GET                                    → { set, set_at }
//   POST { action: 'set', password }       → { set: true, set_at }   new or changed; needs a fresh step-up
//   POST { action: 'remove' }              → { set: false }          needs a fresh step-up
// The step-up is the existing one (app/lib/step-up.ts: the account's second step, or a mailed code when two-step is
// off) and is used up by the change. Every change signs out all OTHER sessions of the account (this one stays), is in
// the activity list and mails the owner (saying how many devices were signed out).
import { ownerGuard } from '@/app/lib/owner';
import { hasStepUp, spendStepUp, STEP_UP_REQUIRED } from '@/app/lib/step-up';
import { getPassword, setPassword, deletePassword, passwordProblem, PepperMissing, logPepperMissing } from '@/app/lib/password';
import { bumpSignInEpoch } from '@/app/lib/signin-code';
import { logAudit } from '@/app/lib/audit';
import { activityCtx } from '@/app/lib/client-info';
import { securityMail } from '@/app/lib/security-mail';
import { revokeOtherSessions } from '@/app/lib/session';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

// Every other cloud session of the account ends (this one stays), and every sign-in started before now (unused links,
// mail codes, pending two-step pages) stops working. In the activity like "Sign out all other devices".
async function signOutOthers(email: string, keepH: string): Promise<number> {
  await bumpSignInEpoch(email);
  if (!keepH) return 0;
  const n = await revokeOtherSessions(email, keepH);
  if (n > 0) await logAudit({ actor: email, role: 'owner', action: 'session.revoke_others', email, detail: `${n} ${n === 1 ? 'device' : 'devices'} · password changed` });
  return n;
}

export async function GET(request: Request) {
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  const rec = await getPassword(who.email);
  return json({ set: !!rec, set_at: rec?.set_at ?? null });
}

export async function POST(request: Request) {
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  const body = (await request.json().catch(() => null)) as { action?: unknown; password?: unknown } | null;
  const action = body?.action;
  if (action !== 'set' && action !== 'remove') return json({ error: 'unknown_action' }, 400);
  if (action === 'set') {
    const problem = passwordProblem(body?.password, who.email);
    if (problem) return json({ error: 'weak', message: problem }, 400);
  }
  if (!(await hasStepUp(who.sessionId))) return json(STEP_UP_REQUIRED, 403);
  // The grant is used up first, before anything changes (KV has no atomic take: this keeps the window as small as it gets).
  await spendStepUp(who.sessionId);
  const before = await getPassword(who.email);
  const ctx = activityCtx(request);

  if (action === 'remove') {
    if (!before) return json({ set: false });
    await deletePassword(who.email);
    const out = await signOutOthers(who.email, who.sessionH);
    await logAudit({ actor: who.email, role: 'owner', action: 'password.remove', email: who.email, ...ctx });
    await securityMail(who.email, 'password.remove', { ...ctx, signedOut: out });
    return json({ set: false, signed_out: out });
  }

  let rec;
  try {
    rec = await setPassword(who.email, body!.password as string);
  } catch (e) {
    if (!(e instanceof PepperMissing)) throw e;
    logPepperMissing(e);
    return json({ error: 'unavailable', message: 'Passwords cannot be saved right now. Try again later.' }, 503);
  }
  const out = await signOutOthers(who.email, who.sessionH);
  await logAudit({ actor: who.email, role: 'owner', action: 'password.set', email: who.email, detail: before ? 'changed' : 'new', ...ctx });
  await securityMail(who.email, before ? 'password.change' : 'password.set', { ...ctx, signedOut: out });
  return json({ set: true, set_at: rec.set_at, signed_out: out });
}
