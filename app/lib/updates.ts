// CLOUD-UPD V1: controller updates from the PG Cloud site manager (contract: CLOUD-UPD CONTRACT.md).
//   heartbeat body  `software`  → parseSoftware (field by field) → SiteStatus.software
//   KV updcmd:<license id>      = what an owner/admin asked from here: { seq, desired?, request?, until }, 1 day at most
//   heartbeat reply `command`   = "pgupd1.<b64url(json)>.<b64url(ed25519 sig)>", signed with the lease key over
//                                 "pgupd1.<b64url(json)>" (the same scheme as the SSO statement, own prefix), fresh
//                                 iat/exp every beat, bound to the holder's controller id and this site's id.
// The controller decides everything else itself (channel allowed, latest version only, its update gate, signatures).
import { kvGet, kvPut, kvDel } from '@/app/lib/kv';
import { signWithLeaseKey } from '@/app/lib/lease';
import type { LicenseRecord } from '@/app/lib/license-db';
import {
  CHANNELS, COMPONENTS, JOB_FINAL, JOB_STATES,
  type JobState, type Pending, type Software, type SoftwareJob, type SoftwarePart, type UpdChannel, type UpdComponent,
} from '@/app/lib/updates-view';

export const UPD_PREFIX = 'pgupd1.';
export const UPD_TTL_S = 86_400;        // a request nobody picks up is forgotten after a day
export const UPD_CMD_LIFE_S = 300;      // exp - iat of one signed command (contract: at most 600)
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

// The `software` field of a heartbeat, rebuilt field by field: nothing the controller sends adds keys, markup or size.
// null = absent or not version 1 (an older controller: the tab says so).
export function parseSoftware(v: unknown): Software | null {
  if (!isObj(v) || v.v !== 1) return null;
  const channels = Array.isArray(v.channels) ? CHANNELS.filter((c) => (v.channels as unknown[]).includes(c)) : [];
  const w = isObj(v.window) ? v.window : null;
  const hhmm = (x: unknown) => (typeof x === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(x) ? x : '');
  const tz = w && typeof w.tz === 'string' && /^[A-Za-z0-9_+\-/]{1,64}$/.test(w.tz) ? w.tz : '';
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
  };
}

// ---- what was asked from here

export type UpdRecord = {
  seq: number;
  desired?: { channel?: UpdChannel; auto_update?: boolean };
  request?: { id: string; component: UpdComponent; version: string; by: string; at: number };
  until: number; // ms; the record is gone after this (also KV TTL)
};
const key = (licenseId: string) => `updcmd:${licenseId}`;

export async function getUpdRecord(licenseId: string, now = Date.now()): Promise<UpdRecord | null> {
  const raw = await kvGet(key(licenseId));
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as UpdRecord;
    if (!r || typeof r.seq !== 'number' || typeof r.until !== 'number' || r.until <= now) return null;
    return r;
  } catch { return null; }
}

export async function putUpdRecord(licenseId: string, r: UpdRecord, now = Date.now()): Promise<void> {
  if (!r.desired && !r.request) { await kvDel(key(licenseId)); return; }
  await kvPut(key(licenseId), JSON.stringify(r), Math.max(60, Math.ceil((r.until - now) / 1000)));
}

// The part of a record the page may show (never who asked).
export function pendingOf(r: UpdRecord | null): Pending | null {
  if (!r || (!r.desired && !r.request)) return null;
  return {
    ...(r.desired ? { desired: { ...r.desired } } : {}),
    ...(r.request ? { request: { id: r.request.id, component: r.request.component, version: r.request.version, at: r.request.at } } : {}),
  };
}

// After a heartbeat: what is done is dropped. A request ends when the controller reports a job with its id as done,
// failed or refused; desired settings end once the controller applied that seq. A controller that turned cloud updates
// off gets nothing at all (and the record goes).
export function settle(r: UpdRecord, sw: Software | null): UpdRecord {
  if (sw && !sw.cloud_allowed) return { seq: r.seq, until: r.until };
  const next: UpdRecord = { ...r };
  if (sw && next.request && sw.job && sw.job.id === next.request.id && JOB_FINAL.includes(sw.job.state)) delete next.request;
  if (sw && next.desired && sw.applied_seq >= next.seq) delete next.desired;
  return next;
}

export type UpdCommand = {
  v: 1; typ: 'upd';
  controller_id: string; site_id: string; seq: number; iat: number; exp: number;
  desired?: { channel?: UpdChannel; auto_update?: boolean };
  request?: { id: string; component: UpdComponent; version: string };
};

const b64u = (s: string) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function signCommand(c: UpdCommand): Promise<string | null> {
  const msg = UPD_PREFIX + b64u(JSON.stringify(c));
  const sig = await signWithLeaseKey(msg);
  return sig ? `${msg}.${sig}` : null;
}

export function buildCommand(r: UpdRecord, controllerId: string, siteId: string, now = Math.floor(Date.now() / 1000)): UpdCommand | null {
  if (!r.desired && !r.request) return null;
  return {
    v: 1, typ: 'upd', controller_id: controllerId, site_id: siteId, seq: r.seq, iat: now, exp: now + UPD_CMD_LIFE_S,
    ...(r.desired ? { desired: { ...r.desired } } : {}),
    ...(r.request ? { request: { id: r.request.id, component: r.request.component, version: r.request.version } } : {}),
  };
}

// The heartbeat side: settle the record with this beat's report, store what is left, and sign a fresh command from it.
// Only for the holder of the site (the controller id the licence is claimed by). Never fails the heartbeat.
export async function commandForBeat(license: LicenseRecord, controllerId: string, sw: Software | null, nowMs = Date.now()): Promise<string | null> {
  try {
    if (!controllerId || license.claimed_by !== controllerId) return null;
    const r = await getUpdRecord(license.id, nowMs);
    if (!r) return null;
    const next = settle(r, sw);
    if (JSON.stringify(next) !== JSON.stringify(r)) await putUpdRecord(license.id, next, nowMs);
    if (!sw || !sw.cloud_allowed) return null; // an older controller cannot read it; an opted-out one does not want it
    const cmd = buildCommand(next, controllerId, license.id, Math.floor(nowMs / 1000));
    return cmd ? await signCommand(cmd) : null;
  } catch {
    return null;
  }
}

// ---- asking (the account routes)

export const newRequestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

export function withDesired(r: UpdRecord | null, sw: Software, change: { channel?: UpdChannel; auto_update?: boolean }, now = Date.now()): UpdRecord {
  const seq = Math.max(r?.seq ?? 0, sw.applied_seq) + 1; // always above what the controller applied, also after a day
  return { ...(r ?? {}), seq, desired: { ...(r?.desired ?? {}), ...change }, until: now + UPD_TTL_S * 1000 };
}

export function withRequest(r: UpdRecord | null, sw: Software, req: { component: UpdComponent; version: string; by: string }, now = Date.now()): UpdRecord {
  return {
    ...(r ?? {}), seq: Math.max(r?.seq ?? 0, sw.applied_seq),
    request: { id: newRequestId(), component: req.component, version: req.version, by: req.by, at: now },
    until: now + UPD_TTL_S * 1000,
  };
}

export { isChannel, isComponent };
