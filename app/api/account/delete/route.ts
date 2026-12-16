export const runtime = 'edge';

// DEL-1 (right to erasure): the owner deletes their own account from the Account tab. Signed-in owner, JSON + same
// origin (ownerGuard); always the session's own account, never one named in the request.
//   POST { confirm: '<the account's e-mail>', end_licenses?: ['<license id>', …] }   (the running licenses the page showed)
//     → 200 { deleted: true }                         everything is gone, this browser is signed out
//     → 400 confirmation_mismatch                     the typed address is not this account's
//     → 409 licenses_running { licenses }             site licenses still run: they end too, so the page asks first
//     → 409 licenses_changed { licenses }             end_licenses is not the set that runs now: the page shows the new list
//     → 403 step_up                                   the fresh step-up (app/lib/step-up.ts) is missing; it is used up here
//     → 500 partial                                   stopped half-way: audited as account.delete.partial, no mail
// The removal is deleteTenant's (app/lib/tenant-admin.ts). Audited (account.delete, in the admin's audit log: the
// owner's own activity list is deleted with the account) and confirmed by mail.
import { ownerGuard } from '@/app/lib/owner';
import { takeStepUp } from '@/app/lib/step-up';
import { deleteOwnAccount } from '@/app/lib/tenant-admin';
import { logAudit } from '@/app/lib/audit';
import { activityCtx } from '@/app/lib/client-info';
import { accountDeletedMail } from '@/app/lib/security-mail';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: Request) {
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  const body = (await request.json().catch(() => null)) as { confirm?: unknown; end_licenses?: unknown } | null;
  const r = await deleteOwnAccount(who.email, body?.confirm, body?.end_licenses, process.env.ADMIN_EMAIL, () => takeStepUp(who.sessionId));
  if (!r.ok) return json({ error: r.error, message: r.message, ...(r.licenses ? { licenses: r.licenses } : {}) }, r.status);

  const ctx = activityCtx(request);
  await logAudit({ actor: who.email, role: 'owner', action: 'account.delete', email: who.email, detail: `${r.licenses} ${r.licenses === 1 ? 'license' : 'licenses'} removed`, ...ctx });
  await accountDeletedMail(who.email, r.ended, ctx);
  const res = json({ deleted: true });
  res.headers.append('Set-Cookie', 'pg_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict');
  return res;
}
