// CLOUD-UPD V1: the account side. Which sites a person sees on the Updates tab (own + shared), and the two changes:
// channel / auto-update, and starting an update. The role decision is siteAccess (app/lib/shares.ts) and nothing else:
// owner/admin may change, a viewer only looks (403), anyone else gets 404 (never reveal another tenant's site).
import { getLicense, getLicensesByEmail, type LicenseRecord } from '@/app/lib/license-db';
import { getSiteStatus, isOnline, type SiteStatus } from '@/app/lib/site-status';
import { siteAccess, sharedSites, type Access } from '@/app/lib/shares';
import { siteName, inUse } from '@/app/lib/account-view';
import { logAudit } from '@/app/lib/audit';
import { getDesired, getRequest, pendingOf, putDesired, putRequest, nextDesired, newRequest, requestExpired, requestLate, isChannel, isComponent, plansUpdates, windowChange } from '@/app/lib/updates';
import { rowFor, siteTime, windowText, COMPONENT_LABEL, CHANNEL_LABEL, type DesiredChange, type UpdChannel, type UpdComponent, type UpdSite } from '@/app/lib/updates-view';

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
  // one at a time per controller; an expired request (not picked up in 30 min), a late Reschedule (never sent) or one
  // for a former holder is replaced
  if (cur && cur.claimed_by === t.l.claimed_by && !requestExpired(cur, sw, now) && !(cur.kind && requestLate(cur, now))) {
    if (cur.kind) return { ...base, ok: false, reason: 'busy', message: 'A change to the planned update is on its way. Try again in a minute.' };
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

// ---- UPD-SCHED S3: the window and the planned update, owner only. The controller checks all of it again and decides.

export type SchedBody =
  | { action: 'window'; site_ids: string[]; days: string; start: string; end: string }
  | { action: 'reschedule'; site_ids: [string]; version: string; at: number }
  | { action: 'skip'; site_ids: [string]; version: string };

// Body checks for POST /api/account/updates/schedule (before any role or step-up decision).
//   window:     { action, site_ids: [..] (one site, or "same window for all sites"), days: "tue,wed" | "", start, end }
//   reschedule: { action, site_id, version, at: unix seconds }
//   skip:       { action, site_id, version }
export function parseSchedule(body: unknown): ({ ok: true } & SchedBody) | Fail {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
  if (b.action === 'window') {
    const ids = Array.isArray(b.site_ids) ? b.site_ids : [];
    if (ids.length === 0 || ids.length > MAX_ITEMS || !ids.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 64)) return fail(400, 'bad_request', 'Which sites?');
    const w = windowChange({ days: b.days as string, start: b.start as string, end: b.end as string });
    if (!w) return fail(400, 'bad_window', 'Pick at least one day, and a start and an end time (HH:MM) that differ.');
    return { ok: true, action: 'window', site_ids: [...new Set(ids as string[])], days: w.update_window_days!, start: w.update_window_start!, end: w.update_window_end! };
  }
  if (b.action !== 'reschedule' && b.action !== 'skip') return fail(400, 'bad_request', 'What should change?');
  if (typeof b.site_id !== 'string' || !b.site_id || b.site_id.length > 64) return fail(400, 'bad_request', 'Which site?');
  if (typeof b.version !== 'string' || !VERSION.test(b.version)) return fail(400, 'bad_request', 'Which update?');
  if (b.action === 'skip') return { ok: true, action: 'skip', site_ids: [b.site_id], version: b.version };
  if (typeof b.at !== 'number' || !Number.isInteger(b.at) || b.at <= 0 || b.at > 4_102_444_800) return fail(400, 'bad_time', 'Pick a date and a time.');
  return { ok: true, action: 'reschedule', site_ids: [b.site_id], version: b.version, at: b.at };
}

// Owner only: an admin or viewer of a shared site sees the plan but does not move it.
export function ownerOnly(targets: Target[]): Fail | null {
  return targets.every((t) => t.access.role === 'owner') ? null : fail(403, 'forbidden', 'Only the owner of a site can plan its updates.');
}

const PLAN_MSG = 'Update this controller to 0.1.130 or later to plan its updates here.';
export type SchedResult = { site_id: string; ok: boolean; reason?: string; message?: string; status?: number; pending?: UpdSite['pending'] };

// The window of one site (the route calls it per site for "same window for all sites").
export async function applyWindow(email: string, t: Target, w: { days: string; start: string; end: string }, ctx: Record<string, string | undefined>, now = Date.now()): Promise<SchedResult> {
  const base = { site_id: t.l.id };
  const why = notReady(t, now);
  if (why) return { ...base, ok: false, reason: why, message: READY_MSG[why] };
  const sw = t.status!.software!;
  if (!plansUpdates(sw)) return { ...base, ok: false, reason: 'old_controller', message: PLAN_MSG };
  const change: DesiredChange = { update_window_days: w.days, update_window_start: w.start, update_window_end: w.end };
  const des = nextDesired(await getDesired(t.l.id), sw, change, t.l.claimed_by!, now);
  const text = windowText({ ...sw, window: { ...sw.window!, enabled: true, days: w.days, start: w.start, end: w.end } });
  await logAudit({ actor: email, role: 'owner', action: 'update.window', email: t.l.email.toLowerCase(), license_id: t.l.id, site: siteName(t.l, t.status), detail: `window ${text}`, ...ctx });
  await putDesired(t.l.id, des);
  const req = await getRequest(t.l.id).catch(() => null);
  return { ...base, ok: true, pending: pendingOf(req?.claimed_by === t.l.claimed_by ? req : null, des, sw, now) };
}

// Reschedule or Cancel the planned update of one site. Only the version the controller itself planned, only inside the
// bounds it reported (min/max), never a skip of a security fix; the controller checks it all again.
export async function requestSchedule(email: string, t: Target, b: Extract<SchedBody, { action: 'reschedule' | 'skip' }>, ctx: Record<string, string | undefined>, now = Date.now()): Promise<SchedResult> {
  const base = { site_id: t.l.id };
  const no = (status: number, reason: string, message: string) => ({ ...base, ok: false, reason, message, status });
  const why = notReady(t, now);
  if (why) return no(409, why, READY_MSG[why]);
  const sw = t.status!.software!;
  if (!plansUpdates(sw)) return no(409, 'old_controller', PLAN_MSG);
  const p = sw.schedule;
  if (!p) return no(409, 'nothing_planned', 'No update is planned on this site.');
  if (p.version !== b.version) return no(409, 'changed', 'The planned update changed. Reload the page.');
  if (p.held) return no(409, 'held', 'PowerGuardian paused this update; it cannot be moved now.');
  const tz = sw.window?.tz ?? '';
  if (b.action === 'skip' && p.security) return no(409, 'security', 'A security fix cannot be skipped; you can move it up to 72 hours.');
  if (b.action === 'reschedule') {
    if (b.at < Math.floor(now / 1000) + 120) return no(400, 'bad_time', 'Pick a time at least 2 minutes from now.');
    if (b.at < p.min) return no(400, 'too_early', `This controller gets ${p.version} from ${siteTime(p.min, tz)}: pick that or later, or install it now.`);
    if (b.at > p.max) return no(400, 'too_late', `The latest time for ${p.security ? 'a security update' : 'an update'} is ${siteTime(p.max, tz)}.`);
  }
  const cur = await getRequest(t.l.id);
  if (cur && cur.claimed_by === t.l.claimed_by && !requestExpired(cur, sw, now) && !requestLate(cur, now)) return no(409, 'busy', 'Another change of this controller is on its way. Try again in a minute.');
  const component: UpdComponent = p.os ? 'os' : 'controller';
  const next = newRequest({ component, version: p.version, by: email, kind: b.action, plan_at: p.at, ...(b.action === 'reschedule' ? { reschedule_at: b.at } : {}) }, t.l.claimed_by!, now);
  // audit first: a change that is asked is always on record
  await logAudit({ actor: email, role: 'owner', action: 'update.schedule', email: t.l.email.toLowerCase(), license_id: t.l.id, site: siteName(t.l, t.status),
    detail: b.action === 'skip' ? `skip ${p.version}` : `${p.version} to ${siteTime(b.at, tz)}`, ...ctx });
  await putRequest(t.l.id, next);
  const des = await getDesired(t.l.id).catch(() => null);
  return { ...base, ok: true, pending: pendingOf(next, des?.claimed_by === t.l.claimed_by ? des : null, sw, now) };
}
