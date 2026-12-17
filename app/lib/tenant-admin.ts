import { deleteAccount, getAccount } from '@/app/lib/accounts';
import { deleteLicense, getLicenses } from '@/app/lib/license-db';
import type { LicenseRecord } from '@/app/lib/license-db';
import { deleteSiteStatus } from '@/app/lib/site-status';
import { deleteBlocker, licenseState, loadTenants } from '@/app/lib/tenants';
import { deleteAllPasskeys } from '@/app/lib/passkeys';
import { revokeAllSessions } from '@/app/lib/session';
import { deleteActivity, logAudit } from '@/app/lib/audit';
import { deleteMfa } from '@/app/lib/mfa';
import { deletePassword } from '@/app/lib/password';
import { STEP_UP_REQUIRED } from '@/app/lib/step-up';
import { bumpSignInEpoch } from '@/app/lib/signin-code';
import { deleteSharesOf } from '@/app/lib/shares';
import { deleteFeedbackOf } from '@/app/lib/feedback';

export type DeleteResult =
  | { ok: true; licenses: number }
  | { ok: false; status: number; error: string; message: string };

const mismatch = { ok: false as const, status: 400, error: 'confirmation_mismatch', message: 'Type the exact e-mail address to confirm.' };
const confirmed = (confirm: unknown, target: string) => typeof confirm === 'string' && confirm.trim().toLowerCase() === target;
const findTenant = async (target: string) => (await loadTenants()).find((t) => t.email === target);
// Every license of one address, add-ons included (the owner's path: no site statuses of all tenants, as loadTenants reads).
const ownLicenses = async (target: string) => (await getLicenses()).filter((l) => l.email.toLowerCase() === target);

// The removal itself, the same for the admin's "Delete customer" and the owner's own "Delete account". First every
// sign-in still in progress stops working (links, mail codes, two-step pages started before now), then shares and
// licenses (they hold the secrets), the password before the second step, the account last, so a failure half-way leaves a tenant that can simply be deleted again. A
// failure half-way writes `<action>.partial` to the audit log with what was done and where it stopped, and throws.
type By = { actor: string; role: 'owner' | 'admin'; action: 'account.delete' | 'tenant.delete' };
class PurgeFailed extends Error {}
const PARTIAL = { ok: false as const, status: 500, error: 'partial', message: 'Not everything could be deleted. Try again; what is left will be removed.' };

async function purgeTenant(target: string, licenses: LicenseRecord[], by: By): Promise<number> {
  const done: string[] = [];
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch {
      await logAudit({ actor: by.actor, role: by.role, action: `${by.action}.partial`, email: target, detail: `done: ${done.join(', ') || 'nothing'} · stopped at ${name}` });
      throw new PurgeFailed(name);
    }
    done.push(name);
  };
  await step('sign-ins', () => bumpSignInEpoch(target));
  // Shares before licenses: the licenses are how the shares of its own sites are found, also on a repeated delete.
  await step('shares', () => deleteSharesOf(target, licenses.map((l) => l.id))); // SHARE-1, both directions
  await step(`${licenses.length} licenses`, async () => {
    for (const l of licenses) {
      await deleteSiteStatus(l.id);
      await deleteLicense(l.id);
    }
  });
  await step('feedback', () => deleteFeedbackOf(target));                         // FEEDBACK-1
  await step('passkeys', () => deleteAllPasskeys(target)); // PASSKEYS-1: a new account under this address never inherits them
  await step('sessions', () => revokeAllSessions(target, Date.now(), true)); // B2 (SESSIONS-1): its signed-in browsers end at once
  await step('activity', () => deleteActivity(target));
  await step('password', () => deletePassword(target));    // CLOUD-AUTH; before the second step, so a half-deleted
  await step('two-step', () => deleteMfa(target));         // account never keeps a password without it
  await step('account', () => deleteAccount(target));
  // Once more after the account, and the index goes: a sign-in that was under way (a passkey) may have made a session
  // after the first round; with the account gone no new one can be made (withSession, app/lib/signin-step.ts).
  await step('late sessions', () => revokeAllSessions(target));
  return licenses.length;
}
const purge = async (target: string, licenses: LicenseRecord[], by: By): Promise<number | null> => {
  try { return await purgeTenant(target, licenses, by); } catch (e) { if (e instanceof PurgeFailed) return null; throw e; }
};

// Removes a tenant's account, licenses (with their token index) and stored site
// status. Refuses while anything is still in use, and never deletes the admin's
// own account.
export async function deleteTenant(email: string, confirm: unknown, adminEmail: string | undefined): Promise<DeleteResult> {
  const target = email.trim().toLowerCase();
  if (!confirmed(confirm, target)) return mismatch;
  if (adminEmail && target === adminEmail.toLowerCase()) {
    return { ok: false, status: 403, error: 'protected', message: 'The global admin account cannot be deleted.' };
  }

  const tenant = await findTenant(target);
  if (!tenant && !(await getAccount(target))) {
    return { ok: false, status: 404, error: 'not_found', message: 'No such tenant.' };
  }
  if (tenant) {
    const blocker = deleteBlocker(tenant);
    if (blocker) return { ok: false, status: 409, error: 'in_use', message: blocker };
  }
  const n = await purge(target, tenant?.licenses ?? [], { actor: adminEmail ?? 'admin', role: 'admin', action: 'tenant.delete' });
  return n === null ? PARTIAL : { ok: true, licenses: n };
}

// DEL-1: what the owner loses by deleting their own account: every site license that still runs (paid or not).
// Add-ons go with their site and are not listed on their own.
export type RunningLicense = { id: string; plan: LicenseRecord['plan']; site_name: string | null; expires_at: string | null };
export function runningLicenses(licenses: LicenseRecord[], now = Date.now()): RunningLicense[] {
  return licenses
    .filter((l) => l.plan !== 'addon_connector' && l.status === 'active' && licenseState(l, now) !== 'expired')
    .map((l) => ({ id: l.id, plan: l.plan, site_name: l.site_name ?? null, expires_at: l.expires_at }));
}
export async function ownRunningLicenses(email: string): Promise<RunningLicense[]> {
  return runningLicenses(await ownLicenses(email.trim().toLowerCase()));
}

export type OwnDeleteResult =
  | { ok: true; licenses: number; ended: RunningLicense[] }
  | { ok: false; status: number; error: string; message: string; licenses?: RunningLicense[] };

// DEL-1 (right to erasure): the signed-in owner deletes their own account. The same removal as deleteTenant, but
// licenses that still run do not block it (the owner cannot revoke them): they end with the account, and only after
// the owner saw that list and sent its ids back (endLicenses); a list that changed meanwhile is refused. takeStepUp uses up the session's fresh step-up (app/lib/step-up.ts):
// without it nothing is removed. It is asked last, so a typo in the address does not cost the confirmation.
export async function deleteOwnAccount(email: string, confirm: unknown, endLicenses: unknown, adminEmail: string | undefined,
  takeStepUp: () => Promise<boolean>): Promise<OwnDeleteResult> {
  const target = email.trim().toLowerCase();
  if (!confirmed(confirm, target)) return mismatch;
  if (adminEmail && target === adminEmail.toLowerCase()) {
    return { ok: false, status: 403, error: 'protected', message: 'This account runs PowerGuardian Cloud and cannot be deleted here.' };
  }
  const mine = await ownLicenses(target);
  const running = runningLicenses(mine);
  const sent = Array.isArray(endLicenses) && endLicenses.every((x) => typeof x === 'string') ? new Set(endLicenses as string[]) : new Set<string>();
  if (running.length && !sent.size) {
    return { ok: false, status: 409, error: 'licenses_running', message: 'Your running licenses end when the account is deleted. Confirm that first.', licenses: running };
  }
  if (sent.size !== running.length || running.some((l) => !sent.has(l.id))) {
    return { ok: false, status: 409, error: 'licenses_changed', message: 'Your licenses changed. Check the list again.', licenses: running };
  }
  if (!(await takeStepUp())) return { ok: false, status: 403, ...STEP_UP_REQUIRED };
  const n = await purge(target, mine, { actor: target, role: 'owner', action: 'account.delete' });
  return n === null ? PARTIAL : { ok: true, licenses: n, ended: running };
}
