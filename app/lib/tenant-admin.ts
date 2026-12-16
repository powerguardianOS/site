import { deleteAccount, getAccount } from '@/app/lib/accounts';
import { deleteLicense, getLicenses } from '@/app/lib/license-db';
import type { LicenseRecord } from '@/app/lib/license-db';
import { deleteSiteStatus } from '@/app/lib/site-status';
import { deleteBlocker, licenseState, loadTenants } from '@/app/lib/tenants';
import { deleteAllPasskeys } from '@/app/lib/passkeys';
import { revokeAllSessions } from '@/app/lib/session';
import { deleteActivity } from '@/app/lib/audit';
import { deleteMfa } from '@/app/lib/mfa';
import { deletePassword } from '@/app/lib/password';
import { STEP_UP_REQUIRED } from '@/app/lib/step-up';

export type DeleteResult =
  | { ok: true; licenses: number }
  | { ok: false; status: number; error: string; message: string };

const mismatch = { ok: false as const, status: 400, error: 'confirmation_mismatch', message: 'Type the exact e-mail address to confirm.' };
const confirmed = (confirm: unknown, target: string) => typeof confirm === 'string' && confirm.trim().toLowerCase() === target;
const findTenant = async (target: string) => (await loadTenants()).find((t) => t.email === target);
// Every license of one address, add-ons included (the owner's path: no site statuses of all tenants, as loadTenants reads).
const ownLicenses = async (target: string) => (await getLicenses()).filter((l) => l.email.toLowerCase() === target);

// The removal itself, the same for the admin's "Delete customer" and the owner's own "Delete account". Order: licenses
// first (they hold the secrets), account last, so a failure half-way leaves a tenant that can simply be deleted again.
async function purgeTenant(target: string, licenses: LicenseRecord[]): Promise<number> {
  for (const l of licenses) {
    await deleteSiteStatus(l.id);
    await deleteLicense(l.id);
  }
  await deleteAllPasskeys(target); // PASSKEYS-1: a new account under this address never inherits them
  await revokeAllSessions(target);  // B2 (SESSIONS-1): its signed-in browsers end at once
  await deleteActivity(target);     // …and its activity list goes
  await deleteMfa(target);          // …and its authenticator secret and recovery codes
  await deletePassword(target);     // CLOUD-AUTH: …and its password
  await deleteAccount(target);
  return licenses.length;
}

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
  return { ok: true, licenses: await purgeTenant(target, tenant?.licenses ?? []) };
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
// the owner saw that and said so (endLicenses). takeStepUp uses up the session's fresh step-up (app/lib/step-up.ts):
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
  if (running.length && endLicenses !== true) {
    return { ok: false, status: 409, error: 'licenses_running', message: 'Your running licenses end when the account is deleted. Confirm that first.', licenses: running };
  }
  if (!(await takeStepUp())) return { ok: false, status: 403, ...STEP_UP_REQUIRED };
  return { ok: true, licenses: await purgeTenant(target, mine), ended: running };
}
