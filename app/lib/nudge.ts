// UPD-NUDGE: a controller sees a new release up to 6 hours late (it checks its update channel every 6 h). The cloud
// already answers its heartbeat every minute, so when a controller reports that it lags the newest version of its
// channel, the signed update command in the reply (app/lib/updates.ts) carries `check_now: true` and the controller runs
// its normal update check now. That is all a nudge does: it carries no version and installs nothing. The controller
// still fetches and verifies the release itself, and its own gates (the STAGE-1 rollout rule, hold, maintenance window,
// auto-update setting) decide. It honours a nudge at most once per 30 minutes.
//
// Rules (fail closed: any doubt or error = no nudge):
//   - only a controller with cloud updates allowed that understands check_now (NUDGE_MIN_CONTROLLER);
//   - only when its version is strictly older than the channel's newest, and it has not seen that version yet;
//   - at most one nudge per controller per NUDGE_GAP_S (KV updnudge:<id>), also across edge isolates;
//   - Test/Beta (NUDGE_CHANNELS): the newest version from <update server>/<channel>/latest.json;
//   - Stable (STAGE-1 N5, planning/stage-1/DESIGN.md §7): the newest version only from the SIGNED manifest
//     (currentRelease, app/lib/rollout.ts); no release, no rollout block or a bad signature = nobody. A hold of that
//     version = nobody. mode 'immediate': like Beta. mode 'staged': only a controller whose group (the same hash as the
//     controller's rolloutGroup, Go, byte for byte) is inside the phase that is open now (the schedule shifted by the
//     hold's delay_s, the same rule as rolloutDecide), or a phase-0 site (rolloutCommandFor said early). So a nudge on
//     Stable only ever removes the wait for a controller the rollout rule already lets go; it never widens a rollout.
//
// The Test/Beta latest.json is read here WITHOUT checking the release signature. That is acceptable only because a
// nudge carries no version and installs nothing: the controller fetches and verifies the manifest itself, and
// rate-limits nudges. A wrong or tampered answer here can at worst cause one extra update check per controller per
// 30 minutes; it can never make a controller install anything.
import { kvGet, kvPut, localOnlyBase } from '@/app/lib/kv';
import { currentRelease, holdState, type Release } from '@/app/lib/rollout';
import type { Software, UpdChannel } from '@/app/lib/updates-view';

// The channels nudged on their (unsigned) latest.json. Stable is nudged only through the signed staged release below,
// never through this list (tests pin it), and a command that moves a controller to Stable carries no check_now.
export const NUDGE_CHANNELS: readonly UpdChannel[] = ['test', 'beta'];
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

// The controller's rollout group for a version, 1..100: exactly controller/rollout_stage.go rolloutGroup
// (1 + big-endian uint64 of sha256("pg-rollout/v1\n" + id + "\n" + version)[0:8] mod 100). Without BigInt (ES2017):
// (hi * 2^32 + lo) mod 100 = ((hi mod 100) * 96 + lo mod 100) mod 100, all exact in a double.
export async function rolloutGroup(controllerId: string, version: string): Promise<number> {
  const h = new DataView(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`pg-rollout/v1\n${controllerId}\n${version}`)));
  return 1 + (((h.getUint32(0) % 100) * 96 + (h.getUint32(4) % 100)) % 100);
}

// Whether the staged schedule (shifted by delayS) lets this group go at nowS: the same walk as Go rolloutDecide (phases
// by time, the first one that reaches the group decides; never before `published`). For a schedule that only grows this
// is group <= openPhase(r, delayS, nowS).pct; for an odd one it stays exactly what the controller will decide.
export function groupOpen(r: Release, delayS: number, nowS: number, group: number): boolean {
  const now = Math.max(nowS, r.published);
  for (const p of [...r.phases].sort((a, b) => a.at - b.at)) {
    if (p.pct < group) continue;
    return p.at + delayS <= now;
  }
  return false;
}

// The Stable version a controller may be nudged towards now, or '' (nobody / not this one). Throws are the caller's.
async function stableTarget(controllerId: string, early: boolean, nowMs: number): Promise<string> {
  const rel = await currentRelease(nowMs); // signed, with a valid rollout block, else null
  if (!rel) return '';
  const hold = await holdState();
  if (hold === 'corrupt') return ''; // a hold record that does not read is never "no hold"
  const mine = hold !== 'none' && hold.version === rel.version ? hold : null; // a hold of an older release says nothing about this one
  if (mine?.held) return '';
  if (rel.mode === 'immediate') return rel.version;
  if (rel.mode !== 'staged') return '';
  if (early) return rel.version; // phase 0, only as rolloutCommandFor decided it (never while held or delayed)
  const group = await rolloutGroup(controllerId, rel.version);
  return groupOpen(rel, mine?.delay_s ?? 0, Math.floor(nowMs / 1000), group) ? rel.version : '';
}

const nudgeKey = (controllerId: string) => `updnudge:${controllerId}`;

// Whether this beat's command should say check_now. `early` = this beat's rollout command says phase 0 (the result of
// rolloutCommandFor for the controller's licence; only that decides phase 0). Never throws; any error = false.
export async function nudgeFor(controllerId: string, sw: Software | null, nowMs = Date.now(), early = false): Promise<boolean> {
  try {
    if (!sw || !sw.cloud_allowed || !/^[0-9a-f]{32,64}$/.test(controllerId)) return false;
    const stable = sw.channel === 'stable';
    if (!stable && !NUDGE_CHANNELS.includes(sw.channel as UpdChannel)) return false;
    const cur = sw.controller.version;
    if (!VERSION_RE.test(cur) || versionOlder(cur, NUDGE_MIN_CONTROLLER)) return false;
    const latest = stable ? await stableTarget(controllerId, early === true, nowMs) : await latestOnChannel(sw.channel as UpdChannel, nowMs);
    if (!versionOlder(cur, latest)) return false;                                 // up to date, newer, or unknown
    if (sw.controller.latest && !versionOlder(sw.controller.latest, latest)) return false; // it has seen it already
    if (await kvGet(nudgeKey(controllerId))) return false;                         // nudged less than 30 min ago
    await kvPut(nudgeKey(controllerId), String(Math.floor(nowMs / 1000)), NUDGE_GAP_S);
    return true;
  } catch {
    return false;
  }
}
