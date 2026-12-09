// CLOUD-UPD V1: controller updates from the PG Cloud site manager (contract: CLOUD-UPD CONTRACT.md).
//   heartbeat body  `software`  → parseSoftware (field by field) → SiteStatus.software
//   KV updreq:<license id>      = an update an owner/admin started from here (one at a time per site), 1 day at most
//   KV upddes:<license id>      = channel / auto-update asked from here, with its seq, 1 day at most
//   Two keys, so the heartbeat (which only ever deletes, and only what it read) never loses a change made meanwhile.
//   heartbeat reply `command`   = "pgupd1.<b64url(json)>.<b64url(ed25519 sig)>", signed with the lease key over
//                                 "pgupd1.<b64url(json)>" (the same scheme as the SSO statement, own prefix), fresh
//                                 iat/exp every beat, bound to the holder's controller id and this site's id.
//                                 check_now (UPD-NUDGE, app/lib/nudge.ts): "run your normal update check now", for a
//                                 controller that lags its Test/Beta channel; never on Stable before STAGE-1.
// The controller decides everything else itself (channel allowed, latest version only, its update gate, signatures).
import { kvGet, kvPut, kvDel } from '@/app/lib/kv';
import { signWithLeaseKey } from '@/app/lib/lease';
import { NUDGE_CHANNELS, nudgeFor } from '@/app/lib/nudge';
import { rolloutCommandFor, type RolloutCommand } from '@/app/lib/rollout';
import type { LicenseRecord } from '@/app/lib/license-db';
import {
  CHANNELS, COMPONENTS, JOB_FINAL, JOB_STATES, ROLLOUT_STATES,
  type JobState, type RolloutState, type SoftwareRollout, type Pending, type Software, type SoftwareJob, type SoftwarePart, type UpdChannel, type UpdComponent,
} from '@/app/lib/updates-view';

export const UPD_PREFIX = 'pgupd1.';
export const UPD_TTL_S = 86_400;        // a request nobody picks up is forgotten after a day
export const UPD_CMD_LIFE_S = 300;      // exp - iat of one signed command (contract: at most 600)
export const UPD_REQ_EXPIRE_MS = 30 * 60_000; // a request no job picked up in 30 min is not sent any more ("Request expired")
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const ID_RE = /^[0-9a-f]{32}$/;
const MAX_TS = 4_102_444_800; // 2100-01-01

const str = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max) : '';
const ver = (v: unknown): string => (typeof v === 'string' && v.length <= 20 && VERSION_RE.test(v) ? v : '');
const ts = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_TS ? v : 0);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isChannel = (v: unknown): v is UpdChannel => typeof v === 'string' && (CHANNELS as string[]).includes(v);
const isComponent = (v: unknown): v is UpdComponent => typeof v === 'string' && (COMPONENTS as string[]).includes(v);

function part(v: unknown): SoftwarePart {
  const o = isObj(v) ? v : {};
  const version = ver(o.version), latest = ver(o.latest);
  return { version, latest, available: o.available === true && !!latest && latest !== version };
}

function job(v: unknown): SoftwareJob | null {
  if (!isObj(v)) return null;
  const id = typeof v.id === 'string' ? v.id.toLowerCase() : '';
  if (!ID_RE.test(id) || !isComponent(v.component) || typeof v.state !== 'string' || !(JOB_STATES as string[]).includes(v.state)) return null;
  return { id, component: v.component, state: v.state as JobState, version: ver(v.version), message: str(v.message, 200), at: ts(v.at) };
}

// software.rollout: one staged stable release. Anything that does not fit is "no report" (null), never a guess.
function rolloutReport(v: unknown): SoftwareRollout | null {
  if (!isObj(v)) return null;
  const version = ver(v.version);
  const group = typeof v.group === 'number' && Number.isInteger(v.group) && v.group >= 1 && v.group <= 100 ? v.group : 0;
  if (!version || !group || typeof v.state !== 'string' || !(ROLLOUT_STATES as readonly string[]).includes(v.state)) return null;
  return { version, group, state: v.state as RolloutState, at: ts(v.at), from: ver(v.from) };
}

// The `software` field of a heartbeat, rebuilt field by field: nothing the controller sends adds keys, markup or size.
// null = absent or not version 1 (an older controller: the tab says so).
export function parseSoftware(v: unknown): Software | null {
  if (!isObj(v) || v.v !== 1) return null;
  const channels = Array.isArray(v.channels) ? CHANNELS.filter((c) => (v.channels as unknown[]).includes(c)) : [];
  const w = isObj(v.window) ? v.window : null;
  const hhmm = (x: unknown) => (typeof x === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(x) ? x : '');
  // IANA names only (Europe/Amsterdam, UTC); older builds may send a path (":/etc/localtime") or "Local" → ""
  const tz = w && typeof w.tz === 'string' && w.tz.length <= 64 && w.tz !== 'Local' && /^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(w.tz) ? w.tz : '';
  const seq = typeof v.applied_seq === 'number' && Number.isInteger(v.applied_seq) && v.applied_seq >= 0 ? Math.min(v.applied_seq, 2 ** 31) : 0;
  return {
    v: 1,
    controller: part(v.controller),
    os: part(v.os),
    channel: isChannel(v.channel) ? v.channel : '',
    channels,
    auto_update: v.auto_update === true,
    window: w ? { enabled: w.enabled === true, start: hhmm(w.start), end: hhmm(w.end), tz } : null,
    cloud_allowed: v.cloud_allowed === true,
    checked_at: ts(v.checked_at),
    blocked: str(v.blocked, 160),
    job: job(v.job),
    applied_seq: seq,
    rollout: rolloutReport(v.rollout),
  };
}

// ---- what was asked from here

export type UpdRequest = { id: string; component: UpdComponent; version: string; by: string; at: number; claimed_by: string };
export type UpdDesired = { seq: number; desired: { channel?: UpdChannel; auto_update?: boolean }; claimed_by: string; at: number };
const reqKey = (licenseId: string) => `updreq:${licenseId}`;
const desKey = (licenseId: string) => `upddes:${licenseId}`;

async function readJson<T>(key: string, ok: (v: T) => boolean): Promise<T | null> {
  const raw = await kvGet(key);
  if (!raw) return null;
  try { const v = JSON.parse(raw) as T; return v && ok(v) ? v : null; } catch { return null; }
}
export const getRequest = (licenseId: string) => readJson<UpdRequest>(reqKey(licenseId), (v) => typeof v.id === 'string' && isComponent(v.component));
export const getDesired = (licenseId: string) => readJson<UpdDesired>(desKey(licenseId), (v) => typeof v.seq === 'number' && !!v.desired);
export const putRequest = (licenseId: string, r: UpdRequest) => kvPut(reqKey(licenseId), JSON.stringify(r), UPD_TTL_S);
export const putDesired = (licenseId: string, d: UpdDesired) => kvPut(desKey(licenseId), JSON.stringify(d), UPD_TTL_S);

// Delete only what was read: re-read first and leave it when it changed meanwhile (a new request id, a higher seq).
async function dropRequest(licenseId: string, id: string): Promise<void> {
  if ((await getRequest(licenseId))?.id === id) await kvDel(reqKey(licenseId));
}
async function dropDesired(licenseId: string, seq: number): Promise<void> {
  const d = await getDesired(licenseId);
  if (d && d.seq <= seq) await kvDel(desKey(licenseId));
}

// 1.2.10 > 1.2.9: numeric per part. -1, 0, 1; "" counts as lowest.
export function cmpVersion(a: string, b: string): number {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  if (!a || !b) return a === b ? 0 : a ? 1 : -1;
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  return 0;
}

// A request is done when the controller reports a job with its id as done/failed/refused, or already runs that version
// (or newer) of that part.
export function requestDone(r: Pick<UpdRequest, 'id' | 'component' | 'version'>, sw: Software): boolean {
  if (sw.job && sw.job.id === r.id && JOB_FINAL.includes(sw.job.state)) return true;
  return !!sw[r.component].version && cmpVersion(sw[r.component].version, r.version) >= 0;
}
// Not picked up within 30 minutes (no job carries its id): no longer sent; the row says "Request expired · try again".
export function requestExpired(r: Pick<UpdRequest, 'id' | 'at'>, sw: Software | null, now = Date.now()): boolean {
  return now - r.at > UPD_REQ_EXPIRE_MS && sw?.job?.id !== r.id;
}

// The part the page may show (never who asked).
export function pendingOf(req: UpdRequest | null, des: UpdDesired | null, sw: Software | null, now = Date.now()): Pending | null {
  if (!req && !des) return null;
  return {
    ...(des ? { desired: { ...des.desired } } : {}),
    ...(req ? { request: { id: req.id, component: req.component, version: req.version, at: req.at, ...(requestExpired(req, sw, now) ? { expired: true } : {}) } } : {}),
  };
}

export type UpdCommand = {
  v: 1; typ: 'upd';
  controller_id: string; site_id: string; seq: number; iat: number; exp: number;
  desired?: { channel?: UpdChannel; auto_update?: boolean };
  request?: { id: string; component: UpdComponent; version: string };
  check_now?: true;
  rollout?: RolloutCommand; // STAGE-1: a hold / delay for one stable release, or phase 0 (early); the controller only ever narrows with it unless early is allowed
};

const b64u = (s: string) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function signCommand(c: UpdCommand): Promise<string | null> {
  const msg = UPD_PREFIX + b64u(JSON.stringify(c));
  const sig = await signWithLeaseKey(msg);
  return sig ? `${msg}.${sig}` : null;
}

export function buildCommand(p: { seq: number; desired?: UpdCommand['desired']; request?: { id: string; component: UpdComponent; version: string }; check_now?: boolean; rollout?: RolloutCommand | null },
  controllerId: string, siteId: string, now = Math.floor(Date.now() / 1000)): UpdCommand | null {
  if (!p.desired && !p.request && !p.check_now && !p.rollout) return null;
  return {
    v: 1, typ: 'upd', controller_id: controllerId, site_id: siteId, seq: p.seq, iat: now, exp: now + UPD_CMD_LIFE_S,
    ...(p.desired ? { desired: { ...p.desired } } : {}),
    ...(p.request ? { request: { id: p.request.id, component: p.request.component, version: p.request.version } } : {}),
    ...(p.check_now === true ? { check_now: true as const } : {}),
    ...(p.rollout ? { rollout: { ...p.rollout } } : {}),
  };
}

// The heartbeat side. Only for a beat that carries `software` (an older controller cannot read a command: no read at
// all) from the holder of the site. What is done, expired for good, or meant for another holder is dropped (only if it
// is still what was read); a fresh command is signed from the rest, with check_now when nudgeFor says so. Never fails
// the heartbeat.
export async function commandForBeat(license: LicenseRecord, controllerId: string, sw: Software | null, nowMs = Date.now()): Promise<string | null> {
  try {
    if (!sw || !controllerId || license.claimed_by !== controllerId) return null;
    let [req, des] = await Promise.all([getRequest(license.id), getDesired(license.id)]);
    // asked for another controller (the licence moved since), or this controller turned cloud updates off
    if (req && (req.claimed_by !== controllerId || !sw.cloud_allowed || requestDone(req, sw))) { await dropRequest(license.id, req.id); req = null; }
    if (des && (des.claimed_by !== controllerId || !sw.cloud_allowed || sw.applied_seq >= des.seq)) { await dropDesired(license.id, des.seq); des = null; }
    if (req && requestExpired(req, sw, nowMs)) req = null; // kept for the page ("Request expired"), not sent
    // Never nudge into another channel's release (a move to Stable): a command that moves the controller there carries no
    // check_now, even when it lags the channel it is on now. nudgeFor never throws: a nudge problem never costs the rest.
    const toOther = des?.desired?.channel !== undefined && des.desired.channel !== sw.channel && !NUDGE_CHANNELS.includes(des.desired.channel);
    // STAGE-1: a hold or phase 0 for the staged stable release; rolloutCommandFor never throws. Its phase-0 word is
    // the only thing that lets nudgeFor nudge a Stable controller outside the open phase.
    const rollout = await rolloutCommandFor(license, sw, nowMs);
    const checkNow = !toOther && await nudgeFor(controllerId, sw, nowMs, rollout?.early === true);
    const cmd = buildCommand({ seq: des?.seq ?? sw.applied_seq, desired: des?.desired, request: req ?? undefined, check_now: checkNow, rollout }, controllerId, license.id, Math.floor(nowMs / 1000));
    return cmd ? await signCommand(cmd) : null;
  } catch {
    return null;
  }
}

// ---- asking (the account routes)

export const newRequestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

export function nextDesired(des: UpdDesired | null, sw: Software, change: { channel?: UpdChannel; auto_update?: boolean }, claimedBy: string, now = Date.now()): UpdDesired {
  const same = des && des.claimed_by === claimedBy ? des : null;
  // always above what the controller applied, also after the record is gone
  return { seq: Math.max(des?.seq ?? 0, sw.applied_seq) + 1, desired: { ...(same?.desired ?? {}), ...change }, claimed_by: claimedBy, at: now };
}

export function newRequest(req: { component: UpdComponent; version: string; by: string }, claimedBy: string, now = Date.now()): UpdRequest {
  return { id: newRequestId(), component: req.component, version: req.version, by: req.by, at: now, claimed_by: claimedBy };
}

export { isChannel, isComponent };
