// UPD-NUDGE: a controller sees a new release up to 6 hours late (it checks its update channel every 6 h). The cloud
// already answers its heartbeat every minute, so when a controller reports that it lags the newest version of its
// channel, the signed update command in the reply (app/lib/updates.ts) carries `check_now: true` and the controller runs
// its normal update check now. That is all a nudge does: the controller still verifies the release itself and its own
// gates, maintenance window and auto-update setting decide. It honours a nudge at most once per 30 minutes.
//
// Rules (fail closed: any doubt or error = no nudge):
//   - only the channels in NUDGE_CHANNELS. Never `stable` until STAGE-1 (staged rollout, planning/stage-1/DESIGN.md §7)
//     exists: a nudge on stable would make every controller pick up a release at once (tests pin this);
//   - only a controller that understands check_now (NUDGE_MIN_CONTROLLER; an older one would log a bad command);
//   - only when its version is strictly older than the channel's newest, and it has not seen that version yet;
//   - at most one nudge per controller per NUDGE_GAP_S (KV), also across edge isolates.
//
// The channel's newest version comes from <update server>/<channel>/latest.json, read here WITHOUT checking the release
// signature. That is acceptable only because a nudge carries no version and installs nothing: the controller fetches and
// verifies the manifest itself, and rate-limits nudges. A wrong or tampered answer here can at worst cause one extra
// update check per controller per 30 minutes; it can never make a controller install anything.
import { kvGet, kvPut, localOnlyBase } from '@/app/lib/kv';
import type { Software, UpdChannel } from '@/app/lib/updates-view';

export const NUDGE_CHANNELS: readonly UpdChannel[] = ['test', 'beta']; // never 'stable' before STAGE-1
export const NUDGE_GAP_S = 30 * 60;
export const NUDGE_MIN_CONTROLLER = '0.1.128'; // the first controller that accepts a command with only check_now
const LATEST_TTL_MS = 5 * 60_000;
const LATEST_FAIL_TTL_MS = 60_000;  // a failing update server is asked again after a minute, not on every beat
const FETCH_TIMEOUT_MS = 3_000;
const MAX_MANIFEST_BYTES = 64 * 1024;
const VERSION_RE = /^(\d{1,4})\.(\d{1,4})\.(\d{1,6})$/;

// The update server the controllers use. An override is only honoured for localhost (tests).
export const updateServerBase = () => localOnlyBase(process.env.PG_UPDATE_BASE_URL, 'https://updates.powerguardian.cloud');

// a < b for two x.y.z versions; anything else (garbage, a pre-release, "") is never older.
export function versionOlder(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const pa = VERSION_RE.exec(a), pb = VERSION_RE.exec(b);
  if (!pa || !pb) return false;
  for (let i = 1; i <= 3; i++) if (Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) < Number(pb[i]);
  return false;
}

async function readCapped(r: Response, max: number): Promise<string | null> {
  if (!r.body) return null;
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { await reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { all.set(p, o); o += p.byteLength; }
  return new TextDecoder().decode(all);
}

// The newest version on a channel per its latest.json, or '' on any error.
async function fetchLatest(channel: UpdChannel): Promise<string> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(`${updateServerBase()}/${channel}/latest.json`, { signal: ctl.signal, redirect: 'error', cache: 'no-store', headers: { accept: 'application/json' } });
    if (r.status !== 200) return '';
    if (Number(r.headers.get('content-length') ?? 0) > MAX_MANIFEST_BYTES) return '';
    const text = await readCapped(r, MAX_MANIFEST_BYTES);
    if (text === null) return '';
    const m = JSON.parse(text) as unknown;
    if (!m || typeof m !== 'object' || Array.isArray(m)) return '';
    const { version, channel: ch } = m as Record<string, unknown>;
    if (ch !== undefined && ch !== channel) return '';
    return typeof version === 'string' && VERSION_RE.test(version) ? version : '';
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

const latestCache = new Map<UpdChannel, { at: number; ttl: number; p: Promise<string> }>();

// Cached per isolate (5 min; a failure 1 min), one fetch in flight per channel.
export function latestOnChannel(channel: UpdChannel, nowMs = Date.now()): Promise<string> {
  const c = latestCache.get(channel);
  if (c && nowMs - c.at >= 0 && nowMs - c.at < c.ttl) return c.p;
  const entry = { at: nowMs, ttl: LATEST_TTL_MS, p: Promise.resolve('') };
  entry.p = fetchLatest(channel).then((v) => { if (!v) entry.ttl = LATEST_FAIL_TTL_MS; return v; });
  latestCache.set(channel, entry);
  return entry.p;
}

const nudgeKey = (controllerId: string) => `updnudge:${controllerId}`;

// Whether this beat's command should say check_now. Never throws; any error = false.
export async function nudgeFor(controllerId: string, sw: Software | null, nowMs = Date.now()): Promise<boolean> {
  try {
    if (!sw || !sw.cloud_allowed || !/^[0-9a-f]{32,64}$/.test(controllerId)) return false;
    if (!NUDGE_CHANNELS.includes(sw.channel as UpdChannel)) return false;
    const cur = sw.controller.version;
    if (!VERSION_RE.test(cur) || versionOlder(cur, NUDGE_MIN_CONTROLLER)) return false;
    const latest = await latestOnChannel(sw.channel as UpdChannel, nowMs);
    if (!versionOlder(cur, latest)) return false;                                 // up to date, newer, or unknown
    if (sw.controller.latest && !versionOlder(sw.controller.latest, latest)) return false; // it has seen it already
    if (await kvGet(nudgeKey(controllerId))) return false;                         // nudged less than 30 min ago
    await kvPut(nudgeKey(controllerId), String(Math.floor(nowMs / 1000)), NUDGE_GAP_S);
    return true;
  } catch {
    return false;
  }
}
