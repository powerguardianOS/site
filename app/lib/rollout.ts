// STAGE-1 N4: the cloud's side of the staged stable rollout (planning/stage-1/DESIGN.md §2, §4, §5, §8).
//   what a release is      the signed latest.json + .sig of the update server, checked with the release public key
//                          (PG_RELEASE_PUBKEY, PEM). Without that key, or with a bad signature, the cloud knows no release
//                          and does nothing: no phase 0, no counting, nothing that could widen a rollout. Fail closed.
//   what a controller did  KV rollout:<channel>:<version>:<controller id>, written from the heartbeat's software.rollout
//   when to stop           pause (hold) when A >= 20 and F/A > 2 %, or A < 20 and F >= 2. A = tried it, F = failed or did
//                          not come back. The hold goes to every controller in its next heartbeat command and to the
//                          update server (worker PUT /_rollout/hold/stable) for the rest. Resume is manual (admin, step-up).
//   phase 0                the heartbeat command says rollout.early for the sites of ADMIN_EMAIL's founder licence only.
// A hold can only narrow what Roy signed: it never installs anything and never makes a phase open sooner.
import { kvGet, kvPut, kvListValues, localOnlyBase } from '@/app/lib/kv';
import { rateLimited } from '@/app/lib/ratelimit';
import { notifyOwner } from '@/app/lib/notify';
import { updateServerBase } from '@/app/lib/nudge';
import type { LicenseRecord } from '@/app/lib/license-db';
import type { Software, SoftwareRollout } from '@/app/lib/updates-view';

export const ROLLOUT_CHANNEL = 'stable';
export const NOT_BACK_S = 20 * 60;        // installing, then no heartbeat at all for this long = did not come back
export const SUCCESS_S = 5 * 60;          // still on the release this long after it was first seen running = it worked
export const STOP_MIN_TRIED = 20;         // below this many controllers two failures are a pattern, above it > 2 %
export const STOP_PERCENT = 2;
export const MAX_DELAY_S = 30 * 86_400;   // the worker refuses a longer delay
const REC_TTL_S = 40 * 86_400;
const MAX_RECORDS = 5_000;
const EVAL_GAP_S = 60;
const FETCH_TIMEOUT_MS = 3_000;
const MAX_MANIFEST_BYTES = 64 * 1024;
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const ID_RE = /^[0-9a-f]{32,64}$/;

const recKey = (version: string, controllerId: string) => `rollout:${ROLLOUT_CHANNEL}:${version}:${controllerId}`;
const recPrefix = (version: string) => `rollout:${ROLLOUT_CHANNEL}:${version}:`;
const HOLD_KEY = `rollout:hold:${ROLLOUT_CHANNEL}`;
const RELEASE_KEY = `rollout:release:${ROLLOUT_CHANNEL}`;

// ---- the release: signed manifest, release key

const b64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function releaseKey(): Promise<CryptoKey | null> {
  const pem = process.env.PG_RELEASE_PUBKEY ?? '';
  const m = /-----BEGIN PUBLIC KEY-----([\s\S]+?)-----END PUBLIC KEY-----/.exec(pem.replace(/\\n/g, '\n'));
  if (!m) return null;
  try {
    return await crypto.subtle.importKey('spki', b64(m[1].replace(/\s+/g, '')), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  } catch { return null; }
}

// RSA-SHA256 (what `openssl dgst -sha256 -sign` makes) over exactly these bytes. false on any doubt.
export async function verifyRelease(data: Uint8Array<ArrayBuffer>, sig: Uint8Array<ArrayBuffer>): Promise<boolean> {
  try {
    const key = await releaseKey();
    return !!key && sig.length > 0 && await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, data);
  } catch { return false; }
}

export type Phase = { pct: number; at: number };
export type Release = { version: string; published: number; mode: 'staged' | 'immediate'; urgent: boolean; phases: Phase[] };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const int = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 4_102_444_800;

// The rollout block of a (verified) manifest. null = no block, or one that does not read cleanly.
export function parseRelease(manifest: unknown): Release | null {
  if (!isObj(manifest) || (manifest.channel !== undefined && manifest.channel !== ROLLOUT_CHANNEL)) return null;
  const r = manifest.rollout;
  if (typeof manifest.version !== 'string' || !VERSION_RE.test(manifest.version) || !isObj(r) || r.v !== 1) return null;
  if ((r.mode !== 'staged' && r.mode !== 'immediate') || !int(r.published) || !Array.isArray(r.phases) || r.phases.length === 0 || r.phases.length > 8) return null;
  const phases: Phase[] = [];
  for (const p of r.phases) {
    if (!isObj(p) || !int(p.at) || typeof p.pct !== 'number' || !Number.isInteger(p.pct) || p.pct < 1 || p.pct > 100) return null;
    phases.push({ pct: p.pct, at: p.at });
  }
  return { version: manifest.version, published: r.published, mode: r.mode, urgent: r.urgent === true, phases };
}

async function readCapped(r: Response, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const buf = new Uint8Array(await r.arrayBuffer());
  return buf.byteLength > max ? null : buf;
}

async function fetchBytes(url: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ctl.signal, redirect: 'error', cache: 'no-store' });
    return r.status === 200 ? await readCapped(r, MAX_MANIFEST_BYTES) : null;
  } catch { return null; } finally { clearTimeout(timer); }
}

const releaseCache: { at: number; p: Promise<Release | null> } = { at: 0, p: Promise.resolve(null) };
export const forgetRelease = () => { releaseCache.at = 0; };

// The stable release as the signed manifest says it, cached per isolate for 5 minutes (a failure for 1 minute).
export function currentRelease(nowMs = Date.now()): Promise<Release | null> {
  if (releaseCache.at && nowMs - releaseCache.at >= 0 && nowMs - releaseCache.at < 5 * 60_000) return releaseCache.p;
  const base = updateServerBase();
  const entry = { at: nowMs, p: Promise.resolve<Release | null>(null) };
  entry.p = (async () => {
    const [m, s] = await Promise.all([fetchBytes(`${base}/${ROLLOUT_CHANNEL}/latest.json`), fetchBytes(`${base}/${ROLLOUT_CHANNEL}/latest.json.sig`)]);
    if (!m || !s || !(await verifyRelease(m, s))) return null;
    try { return parseRelease(JSON.parse(new TextDecoder().decode(m))); } catch { return null; }
  })().then((r) => { if (!r && releaseCache.p === entry.p) releaseCache.at = nowMs - 4 * 60_000; return r; }); // a miss is asked again after a minute
  releaseCache.at = entry.at; releaseCache.p = entry.p;
  return entry.p;
}

// The phase that is open at `now` for a schedule shifted by delay_s: 0 = none yet. (The controller decides for itself;
// this is only what the admin screen shows.)
export function openPhase(r: Release, delayS: number, nowS: number): { index: number; pct: number } {
  let index = 0, pct = 0;
  r.phases.forEach((p, i) => { if (p.at + delayS <= Math.max(nowS, r.published)) { index = i + 1; pct = p.pct; } });
  return { index, pct };
}

// ---- what a controller did

export type Rec = {
  site: string;          // site name as the controller reported it (for the list in the admin view)
  group: number;
  state: string;         // the last reported software.rollout.state
  from: string;
  first_installing: number; // unix s, 0 = never seen
  first_running: number;    // unix s, 0 = never seen on the release
  failed_at: number;        // unix s, 0 = no failure
  last_beat: number;
};

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
export function parseRec(raw: string | null): Rec | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (!isObj(o)) return null;
    return { site: typeof o.site === 'string' ? o.site.slice(0, 80) : '', group: num(o.group), state: typeof o.state === 'string' ? o.state.slice(0, 20) : '', from: typeof o.from === 'string' ? o.from.slice(0, 20) : '',
      first_installing: num(o.first_installing), first_running: num(o.first_running), failed_at: num(o.failed_at), last_beat: num(o.last_beat) };
  } catch { return null; }
}

// One heartbeat folded into the controller's record (pure). `running` = the controller_version it reported is the release.
export function foldBeat(prev: Rec | null, site: string, ro: SoftwareRollout, running: boolean, nowS: number): Rec {
  const r: Rec = prev ? { ...prev } : { site: '', group: ro.group, state: '', from: '', first_installing: 0, first_running: 0, failed_at: 0, last_beat: 0 };
  r.site = site.slice(0, 80); r.group = ro.group; r.state = ro.state; r.last_beat = nowS;
  if (ro.from) r.from = ro.from;
  if (ro.state === 'installing' && !r.first_installing) r.first_installing = nowS;
  if (running && !r.first_running) r.first_running = nowS;
  // F: it said so itself, or the release was seen running and then the version went back (crash-loop fallback)
  if (!r.failed_at && (ro.state === 'failed' || ro.state === 'rolled_back' || (r.first_running && !running))) r.failed_at = nowS;
  return r;
}

export type Tally = {
  tried: number; failed: number; notBack: number; succeeded: number; installing: number; waiting: number; held: number; eligible: number; done: number;
  bad: { site: string; why: 'failed' | 'not_back'; since: number }[];
};

export function tally(recs: Rec[], nowS: number, sinceS = 0): Tally {
  const t: Tally = { tried: 0, failed: 0, notBack: 0, succeeded: 0, installing: 0, waiting: 0, held: 0, eligible: 0, done: 0, bad: [] };
  for (const r of recs) {
    const attempted = r.first_installing > 0 || r.first_running > 0 || r.failed_at > 0;
    if (attempted) t.tried++;
    // a failure from before the last resume was dealt with then; counting it again would stop the rollout at once
    const failed = r.failed_at > sinceS && r.failed_at > 0;
    const notBack = !failed && r.first_installing > 0 && !r.first_running && nowS - r.last_beat > NOT_BACK_S && r.last_beat > sinceS;
    if (failed) { t.failed++; t.bad.push({ site: r.site, why: 'failed', since: r.failed_at }); }
    else if (notBack) { t.notBack++; t.bad.push({ site: r.site, why: 'not_back', since: r.last_beat }); }
    else if (r.first_running && !r.failed_at && nowS - r.first_running >= SUCCESS_S) t.succeeded++;
    if (r.state === 'installing' && !failed && !notBack) t.installing++;
    else if (r.state === 'waiting') t.waiting++;
    else if (r.state === 'held') t.held++;
    else if (r.state === 'eligible') t.eligible++;
    if (r.state === 'done') t.done++;
  }
  return t;
}

// D2: two failures when fewer than 20 controllers tried, more than 2 % otherwise.
export function shouldStop(t: Pick<Tally, 'tried' | 'failed' | 'notBack'>): boolean {
  const f = t.failed + t.notBack;
  return t.tried >= STOP_MIN_TRIED ? f * 100 > STOP_PERCENT * t.tried : f >= 2;
}

// ---- the hold

export type Hold = { v: 1; version: string; held: boolean; since: number; delay_s: number; reason: string; by: 'auto' | 'admin'; resumed_at: number; resume_f: number; file: boolean };

export async function getHold(): Promise<Hold | null> {
  const raw = await kvGet(HOLD_KEY);
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (!isObj(o) || o.v !== 1 || typeof o.version !== 'string' || !VERSION_RE.test(o.version)) return null;
    return { v: 1, version: o.version, held: o.held === true, since: num(o.since), delay_s: Math.min(Math.max(num(o.delay_s), 0), MAX_DELAY_S),
      reason: typeof o.reason === 'string' ? o.reason.slice(0, 200) : '', by: o.by === 'admin' ? 'admin' : 'auto', resumed_at: num(o.resumed_at), resume_f: num(o.resume_f), file: o.file === true };
  } catch { return null; }
}

// Like getHold, but tells a missing hold from one that does not read cleanly (broken JSON, v !== 1, a bad version, held
// not a boolean, delay_s not a number). For a caller that must fail closed (the Stable nudge): 'corrupt' is never
// "no hold". getHold (and so rolloutCommandFor and the admin screen) keeps its lenient reading.
export async function holdState(): Promise<'none' | 'corrupt' | Hold> {
  const raw = await kvGet(HOLD_KEY);
  if (raw === null || raw === undefined) return 'none';
  try {
    const o = JSON.parse(raw) as unknown;
    if (!isObj(o) || o.v !== 1 || typeof o.version !== 'string' || !VERSION_RE.test(o.version) || typeof o.held !== 'boolean') return 'corrupt';
    if (o.delay_s !== undefined && (typeof o.delay_s !== 'number' || !Number.isFinite(o.delay_s))) return 'corrupt';
    return (await getHold()) ?? 'corrupt';
  } catch { return 'corrupt'; }
}

// Writes the hold to the update server's rollout-hold.json (worker, Bearer HOLD_TOKEN). false = not written (no token
// yet, or the server said no): the controllers that beat still get it through their heartbeat command.
async function pushHold(h: Hold): Promise<boolean> {
  const token = process.env.HOLD_TOKEN;
  if (!token) return false;
  const base = localOnlyBase(process.env.PG_UPDATE_BASE_URL, 'https://updates.powerguardian.cloud');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(`${base}/_rollout/hold/${ROLLOUT_CHANNEL}`, {
      signal: ctl.signal, method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ v: 1, version: h.version, held: h.held, since: h.since, delay_s: h.delay_s, reason: h.reason }),
    });
    return r.status === 200;
  } catch { return false; } finally { clearTimeout(timer); }
}

async function saveHold(h: Hold): Promise<Hold> {
  const out = { ...h, file: await pushHold(h) };
  await kvPut(HOLD_KEY, JSON.stringify(out), REC_TTL_S);
  return out;
}

export async function pause(version: string, by: 'auto' | 'admin', reason: string, nowS = Math.floor(Date.now() / 1000), resumeF = 0): Promise<Hold> {
  const prev = await getHold();
  const delay = prev && prev.version === version ? prev.delay_s : 0; // what earlier pauses already shifted stays
  return saveHold({ v: 1, version, held: true, since: nowS, delay_s: delay, reason: reason.slice(0, 200), by, resumed_at: prev?.version === version ? prev.resumed_at : 0, resume_f: prev?.version === version ? prev.resume_f : resumeF, file: false });
}

// Phases continue where they stopped: the schedule moves later by the length of the pause (D5). `f` = how many had failed.
export async function resume(f: number, nowS = Math.floor(Date.now() / 1000)): Promise<Hold | null> {
  const h = await getHold();
  if (!h || !h.held) return null;
  return saveHold({ ...h, held: false, delay_s: Math.min(h.delay_s + Math.max(0, nowS - h.since), MAX_DELAY_S), resumed_at: nowS, resume_f: f });
}

// ---- heartbeat side

async function recordsOf(version: string): Promise<{ recs: Rec[]; truncated: boolean }> {
  const { entries, truncated } = await kvListValues(recPrefix(version), MAX_RECORDS);
  return { recs: entries.map(([, v]) => parseRec(v)).filter((r): r is Rec => !!r), truncated };
}

export async function evaluate(version: string, nowS = Math.floor(Date.now() / 1000)): Promise<Hold | null> {
  const hold = await getHold();
  if (hold && hold.version === version && hold.held) {
    if (!hold.file) await saveHold(hold); // the update server missed it: try again (at most once a minute, like every evaluation)
    return null;
  }
  const { recs } = await recordsOf(version);
  const sinceF = hold && hold.version === version ? hold.resumed_at : 0;
  const t = tally(recs, nowS, sinceF);
  // after a resume it only fires again for a failure that came after it
  if (!shouldStop(t)) return null;
  const h = await pause(version, 'auto', `${t.failed + t.notBack} of ${t.tried} controllers did not come back`, nowS, t.failed + t.notBack);
  await notifyAdmin(version, t);
  return h;
}

async function notifyAdmin(version: string, t: Tally): Promise<void> {
  const to = process.env.ADMIN_EMAIL?.trim();
  if (!to) return;
  const lines = t.bad.slice(0, 20).map((b) => `- ${b.site || 'unnamed site'}: ${b.why === 'failed' ? 'the update failed or went back' : 'did not come back'}`);
  await notifyOwner(to, `Rollout of ${version} paused automatically`,
    `${t.failed + t.notBack} of ${t.tried} controllers that tried ${version} did not come back. The rollout is paused: no further controller gets it by itself, and controllers that already know of the pause stop at their next check.\n\n${lines.join('\n')}\n\nLook at it in the admin portal under Rollout, then resume or leave it paused. Resuming is always your decision.`);
}

// Called with every heartbeat of a holder that carries software.rollout. Never throws: a rollout problem must not cost
// the controller its lease or its command.
export async function recordRolloutBeat(controllerId: string, site: string, controllerVersion: string, sw: Software | null, nowMs = Date.now()): Promise<void> {
  try {
    const ro = sw?.rollout;
    if (!ro || !ID_RE.test(controllerId)) return;
    // only the release the signed manifest names: a controller cannot start records (or a pause) for a version of its own invention
    const rel = await currentRelease(nowMs);
    if (!rel || rel.mode !== 'staged' || rel.version !== ro.version) return;
    const key = recKey(ro.version, controllerId);
    const nowS = Math.floor(nowMs / 1000);
    const rec = foldBeat(parseRec(await kvGet(key)), site, ro, controllerVersion === ro.version, nowS);
    await kvPut(key, JSON.stringify(rec), REC_TTL_S);
    if (!(await rateLimited(`rollout:eval:${ro.version}`, 1, EVAL_GAP_S))) await evaluate(ro.version, nowS);
  } catch (e) {
    console.error('[rollout] beat not recorded', e);
  }
}

// ---- command side: what a controller's signed update command says about the rollout

export type RolloutCommand = { version: string; held?: true; delay_s?: number; early?: true };

// Phase 0: the sites of ADMIN_EMAIL's founder licence (the holder of this licence record; a minted site counts, its root
// is checked by withRoot before this is called).
export function isPhaseZero(l: Pick<LicenseRecord, 'email' | 'plan' | 'status'>, adminEmail = process.env.ADMIN_EMAIL): boolean {
  return !!adminEmail && l.plan === 'founder' && l.status === 'active' && l.email.toLowerCase() === adminEmail.trim().toLowerCase();
}

// null = nothing to say. A hold (or a delay left over from one) always goes along; `early` only for phase 0, only for the
// release the signed manifest names, and never while that version is held.
export async function rolloutCommandFor(license: Pick<LicenseRecord, 'email' | 'plan' | 'status'>, sw: Software | null, nowMs = Date.now()): Promise<RolloutCommand | null> {
  try {
    if (!sw) return null;
    const hold = await getHold();
    const rel = await currentRelease(nowMs);
    // a hold or delay of an older release says nothing about this one (and must not hide phase 0 of the new one)
    if (hold && (hold.held || hold.delay_s > 0) && (!rel || rel.version === hold.version)) {
      return { version: hold.version, ...(hold.held ? { held: true as const } : {}), ...(hold.delay_s > 0 ? { delay_s: hold.delay_s } : {}) };
    }
    if (!isPhaseZero(license)) return null;
    if (!rel || rel.mode !== 'staged') return null;
    return { version: rel.version, early: true };
  } catch {
    return null;
  }
}

// ---- the release POST from publish-release.sh

export type ReleasePost = { channel: string; version: string; published: number };
export function parseReleasePost(raw: string): ReleasePost | null {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (!isObj(o) || typeof o.channel !== 'string' || !['stable', 'beta', 'test'].includes(o.channel)) return null;
    if (typeof o.version !== 'string' || !VERSION_RE.test(o.version) || !int(o.published)) return null;
    return { channel: o.channel, version: o.version, published: o.published };
  } catch { return null; }
}

export async function noteRelease(p: ReleasePost): Promise<void> {
  if (p.channel === ROLLOUT_CHANNEL) { await kvPut(RELEASE_KEY, JSON.stringify(p), REC_TTL_S); forgetRelease(); }
}
export async function knownRelease(): Promise<ReleasePost | null> {
  const raw = await kvGet(RELEASE_KEY);
  try { return raw ? parseReleasePost(raw) : null; } catch { return null; }
}

// ---- the admin screen

export type RolloutView = {
  release: Release | null;      // null: the signed manifest could not be read or checked
  version: string;              // what is being rolled out (manifest, else the last publish note)
  phase: { index: number; of: number; pct: number } | null;
  everyoneAt: number;           // unix s the last phase opens (shifted by the hold's delay), 0 = unknown
  hold: Hold | null;
  tally: Tally;
  truncated: boolean;
  now: number;
};

export async function rolloutView(nowMs = Date.now()): Promise<RolloutView> {
  const nowS = Math.floor(nowMs / 1000);
  const [release, hold, note] = await Promise.all([currentRelease(nowMs), getHold(), knownRelease()]);
  const version = release?.version ?? note?.version ?? hold?.version ?? '';
  const delay = hold && hold.version === version ? hold.delay_s : 0;
  const { recs, truncated } = version ? await recordsOf(version) : { recs: [], truncated: false };
  const sinceF = hold && hold.version === version ? hold.resumed_at : 0;
  const p = release && release.mode === 'staged' ? openPhase(release, delay, nowS) : null;
  const last = release ? release.phases[release.phases.length - 1].at + delay : 0;
  return { release, version, phase: p && release ? { index: p.index, of: release.phases.length, pct: p.pct } : null, everyoneAt: last, hold,
    tally: tally(recs, nowS, sinceF), truncated, now: nowS };
}
