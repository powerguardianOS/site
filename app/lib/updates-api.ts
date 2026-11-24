// CLOUD-UPD V1: the account side. Which sites a person sees on the Updates tab (own + shared), and the two changes:
// channel / auto-update, and starting an update. The role decision is siteAccess (app/lib/shares.ts) and nothing else:
// owner/admin may change, a viewer only looks (403), anyone else gets 404 (never reveal another tenant's site).
import { getLicense, getLicensesByEmail, type LicenseRecord } from '@/app/lib/license-db';
import { getSiteStatus, isOnline, type SiteStatus } from '@/app/lib/site-status';
import { siteAccess, sharedSites, type Access } from '@/app/lib/shares';
import { siteName, inUse } from '@/app/lib/account-view';
import { logAudit } from '@/app/lib/audit';
import { getDesired, getRequest, pendingOf, putDesired, putRequest, nextDesired, newRequest, requestExpired, isChannel, isComponent } from '@/app/lib/updates';
import { rowFor, COMPONENT_LABEL, CHANNEL_LABEL, type UpdChannel, type UpdComponent, type UpdSite } from '@/app/lib/updates-view';

type Fail = { ok: false; status: number; error: string; message: string };
const fail = (status: number, error: string, message: string): Fail => ({ ok: false, status, error, message });
export const MAX_ITEMS = 20;

function siteView(l: LicenseRecord, status: SiteStatus | null, role: Access['role'], pending: UpdSite['pending'], now: number): UpdSite {
  return {
    id: l.id, name: siteName(l, status), model: status?.model || null, role,
    online: isOnline(status, now), last_seen: status?.received_at ?? null,
    software: status?.software ?? null, pending,
  };
}

// The account's own sites in use, then the sites shared with it. Sorted by name.
export async function listUpdates(email: string, now = Date.now()): Promise<UpdSite[]> {
  const [mine, shared] = await Promise.all([getLicensesByEmail(email), sharedSites(email, now).catch(() => [])]); // one round trip, not two
  const own = mine.filter((l) => l.plan !== 'addon_connector' && l.status === 'active');
  const entries: { l: LicenseRecord; role: Access['role'] }[] = own.map((l) => ({ l, role: 'owner' as const }));
  for (const s of shared) {
    if (entries.some((e) => e.l.id === s.site_id)) continue;
    const l = await getLicense(s.site_id);
    if (l) entries.push({ l, role: s.role });
  }
  const out = await Promise.all(entries.map(async ({ l, role }) => {
    const [status, req, des] = await Promise.all([getSiteStatus(l.id), getRequest(l.id).catch(() => null), getDesired(l.id).catch(() => null)]);
    if (role === 'owner' && !inUse(l, status)) return null; // a licence no controller uses is not a site here
    // only what was asked for the controller that holds the site now
    const holder = l.claimed_by ?? '';
    return siteView(l, status, role, pendingOf(req?.claimed_by === holder ? req : null, des?.claimed_by === holder ? des : null, status?.software ?? null, now), now);
  }));
  return out.filter((s): s is UpdSite => !!s).sort((a, b) => a.name.localeCompare(b.name));
}

export async function updatesPage(email: string, now = Date.now()): Promise<{ sites: UpdSite[]; now: number }> {
  return { sites: await listUpdates(email, now), now };
}

type Target = { l: LicenseRecord; access: Access; status: SiteStatus | null };

// Every site of the request must be one this person may change. A stranger's site anywhere in it → 404 for all of it,
// a viewer's → 403 for all of it; nothing is changed then.
export async function resolveTargets(email: string, ids: string[]): Promise<{ ok: true; targets: Target[] } | Fail> {
  const found = await Promise.all(ids.map(async (id): Promise<Target | null> => {
    const access = typeof id === 'string' && id.length <= 64 ? await siteAccess(email, id) : null;
    if (!access) return null;
    const [l, status] = await Promise.all([getLicense(id), getSiteStatus(id)]);
    return l ? { l, access, status } : null;
  }));
  if (found.some((t) => !t)) return fail(404, 'not_found', 'That site is not on your account.');
  const targets = found as Target[];
  if (targets.some((t) => t.access.role === 'viewer')) return fail(403, 'forbidden', 'You can view this site, but only its owner or an admin can change updates.');
  return { ok: true, targets };
}

// Body checks for POST /api/account/updates/settings (before any role or step-up decision).
export function parseSettings(body: unknown): { ok: true; site_id: string; change: { channel?: UpdChannel; auto_update?: boolean } } | Fail {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (typeof b.site_id !== 'string' || !b.site_id) return fail(400, 'bad_request', 'Which site?');
  const change: { channel?: UpdChannel; auto_update?: boolean } = {};
  if (b.channel !== undefined) { if (!isChannel(b.channel)) return fail(400, 'bad_channel', 'Unknown channel.'); change.channel = b.channel; }
  if (b.auto_update !== undefined) { if (typeof b.auto_update !== 'boolean') return fail(400, 'bad_request', 'auto_update is true or false.'); change.auto_update = b.auto_update; }
  if (change.channel === undefined && change.auto_update === undefined) return fail(400, 'bad_request', 'Nothing to change.');
  return { ok: true, site_id: b.site_id, change };
}

export function parseInstall(body: unknown): { ok: true; items: { site_id: string; component: UpdComponent }[] } | Fail {
  const items = (body && typeof body === 'object' ? (body as Record<string, unknown>).items : null);
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) return fail(400, 'bad_request', 'Which updates?');
  const out: { site_id: string; component: UpdComponent }[] = [];
  for (const it of items) {
    const o = (it && typeof it === 'object' ? it : {}) as Record<string, unknown>;
    if (typeof o.site_id !== 'string' || !o.site_id || !isComponent(o.component)) return fail(400, 'bad_request', 'Which updates?');
    if (!out.some((x) => x.site_id === o.site_id && x.component === o.component)) out.push({ site_id: o.site_id, component: o.component as UpdComponent });
  }
  return { ok: true, items: out };
}

// Why a site cannot take a change from here right now ('' = it can).
function notReady(t: Target, now: number): string {
  if (!t.l.claimed_by) return 'no_controller';
  if (!isOnline(t.status, now)) return 'offline';
  if (!t.status?.software) return 'old_controller';
  if (!t.status.software.cloud_allowed) return 'cloud_off';
  return '';
}
const READY_MSG: Record<string, string> = {
  no_controller: 'No controller holds this site yet.',
  offline: 'This site is offline.', old_controller: 'Update this controller to 0.1.123 or later to manage updates here.',
  cloud_off: 'Updates from PG Cloud are turned off on this controller.',
};

export async function applySettings(email: string, t: Target, change: { channel?: UpdChannel; auto_update?: boolean }, ctx: Record<string, string | undefined>, now = Date.now()) {
  const why = notReady(t, now);
  if (why) return fail(409, why, READY_MSG[why]);
  const sw = t.status!.software!;
  if (change.channel && !sw.channels.includes(change.channel)) return fail(409, 'channel_not_offered', 'This controller does not offer that channel.');
  const des = nextDesired(await getDesired(t.l.id), sw, change, t.l.claimed_by!, now);
  await putDesired(t.l.id, des);
  const what = [change.channel ? `channel ${CHANNEL_LABEL[change.channel]}` : '', change.auto_update !== undefined ? `auto-update ${change.auto_update ? 'on' : 'off'}` : ''].filter(Boolean).join(', ');
  await logAudit({ actor: email, role: 'owner', action: 'update.settings', email: t.l.email.toLowerCase(), license_id: t.l.id, site: siteName(t.l, t.status), detail: `${what} · as ${t.access.role}`, ...ctx });
  const req = await getRequest(t.l.id).catch(() => null);
  return { ok: true as const, pending: pendingOf(req?.claimed_by === t.l.claimed_by ? req : null, des, sw, now) };
}

export type InstallResult = { site_id: string; component: UpdComponent; ok: boolean; request_id?: string; version?: string; reason?: string; message?: string };

// One install item. Only the latest version the controller itself reported for its channel, never anything else.
export async function requestOne(email: string, t: Target, component: UpdComponent, ctx: Record<string, string | undefined>, now = Date.now()): Promise<InstallResult> {
  const base = { site_id: t.l.id, component };
  const why = notReady(t, now);
  if (why) return { ...base, ok: false, reason: why, message: READY_MSG[why] };
  const sw = t.status!.software!;
  const cur = await getRequest(t.l.id);
  // one at a time per controller; an expired request (not picked up in 30 min) or one for a former holder is replaced
  if (cur && cur.claimed_by === t.l.claimed_by && !requestExpired(cur, sw, now)) {
    if (cur.component === component) return { ...base, ok: true, request_id: cur.id, version: cur.version }; // already on its way
    return { ...base, ok: false, reason: 'busy', message: 'Another update of this controller runs first.' };
  }
  const site: UpdSite = { id: t.l.id, name: '', model: null, role: t.access.role, online: true, last_seen: now, software: sw, pending: null };
  const row = rowFor(site, component, now);
  if (!row.canUpdate || !row.latest) return { ...base, ok: false, reason: 'not_available', message: row.state || 'Nothing to install.' };
  const next = newRequest({ component, version: row.latest, by: email }, t.l.claimed_by!, now);
  await putRequest(t.l.id, next);
  await logAudit({ actor: email, role: 'owner', action: 'update.request', email: t.l.email.toLowerCase(), license_id: t.l.id, site: siteName(t.l, t.status),
    detail: `${COMPONENT_LABEL[component]} ${sw[component].version} → ${row.latest} · as ${t.access.role}`, ...ctx });
  return { ...base, ok: true, request_id: next.id, version: row.latest };
}
