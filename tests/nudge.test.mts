// UPD-NUDGE (site side): the heartbeat command says check_now to a controller that lags its Test/Beta channel, and on
// Stable (STAGE-1 N5) only towards the signed release, only for a group inside the open phase (or phase 0), never during
// a hold; at most once per 30 minutes per controller, and never on any doubt (fail closed).
// Run: npx tsx tests/nudge.test.mts      (KV_BACKEND=d1: the same against D1)
import { kv, kvExp, get, put, seed, lic, check, done, PUBKEY } from './harness.mts';

const { nudgeFor, versionOlder, latestOnChannel, NUDGE_CHANNELS, NUDGE_GAP_S, NUDGE_MIN_CONTROLLER } = await import('../app/lib/nudge.ts');
const { rolloutGroup, groupOpen } = await import('../app/lib/nudge.ts');
const { forgetRelease } = await import('../app/lib/rollout.ts');
const { parseSoftware, putDesired, UPD_PREFIX } = await import('../app/lib/updates.ts');
const { POST: heartbeat } = await import('../app/api/cloud/heartbeat/route.ts');

// ---- the update server: what each channel's latest.json answers, and what was asked
const UPD = 'https://updates.powerguardian.cloud/';
type Answer = { status?: number; body?: string; throws?: boolean; slow?: boolean };
const answers: Record<string, Answer> = {};
const stableFiles: Record<string, string | Uint8Array> = {}; // stable/latest.json and stable/latest.json.sig
const asked: string[] = [];
let kvPutFails = false;
const harnessFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
  const u = String(url);
  if (u.startsWith(UPD)) {
    const ch = u.slice(UPD.length).split('/')[0];
    asked.push(u.slice(UPD.length));
    if (ch === 'stable') { const f = stableFiles[u.slice(UPD.length)]; return f === undefined ? new Response('', { status: 404 }) : new Response(f); }
    const a = answers[ch] ?? { status: 404, body: '' };
    if (a.throws) throw new TypeError('network down');
    if (a.slow) return new Promise((_, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    return new Response(a.body ?? '', { status: a.status ?? 200 });
  }
  if (kvPutFails && /updnudge/.test(u + String(init.body ?? '')) && (init.method === 'PUT' || init.method === 'POST')) return new Response('{}', { status: 500 });
  return harnessFetch(url, init);
}) as typeof fetch;
const manifest = (version: unknown, channel?: string) => JSON.stringify({ ...(channel ? { channel } : {}), version, artifacts: {} });
const setLatest = (ch: string, a: Answer) => { answers[ch] = a; };

let clock = Date.now();
const later = () => (clock += 6 * 60_000); // past the 5-minute cache of latest.json
let n = 0;
const cid = () => (++n).toString(16).padStart(64, 'a');
const sw = (o: Record<string, unknown> = {}) => parseSoftware({
  v: 1, controller: { version: '0.1.128', latest: '0.1.128', available: false }, os: { version: '', latest: '', available: false },
  channel: 'beta', channels: ['stable', 'beta', 'test'], auto_update: true, window: null, cloud_allowed: true, checked_at: 1, blocked: '', applied_seq: 0, ...o,
});

console.log('versionOlder: x.y.z only, numeric per part');
check('0.1.9 < 0.1.10, 0.9.99 < 1.0.0', versionOlder('0.1.9', '0.1.10') && versionOlder('0.9.99', '1.0.0'));
check('equal and newer are not older', !versionOlder('0.1.130', '0.1.130') && !versionOlder('0.1.131', '0.1.130') && !versionOlder('1.0.0', '0.9.99'));
check('garbage on either side → never older', ['', 'dev', '0.1', '0.1.130-rc.1', 'v0.1.130', '0.1.130 ', '1.2.3.4', 5, null, undefined]
  .every((g) => !versionOlder(g, '0.1.130') && !versionOlder('0.1.1', g)));

console.log('\nthe channel list: Test/Beta on their latest.json; Stable only through the signed release');
check('NUDGE_CHANNELS is exactly test + beta', JSON.stringify([...NUDGE_CHANNELS].sort()) === '["beta","test"]' && !(NUDGE_CHANNELS as string[]).includes('stable'));
setLatest('beta', { body: manifest('0.1.130', 'beta') });
setLatest('test', { body: manifest('0.1.131', 'test') });
asked.length = 0;
check('a Stable controller far behind, no signed release on the server → never nudged', !(await nudgeFor(cid(), sw({ channel: 'stable', controller: { version: '0.1.128', latest: '0.1.128' } }), clock)));

console.log('\nTest/Beta: lagging → nudged; otherwise not');
check('Beta 0.1.128 with 0.1.130 out → nudged', await nudgeFor(cid(), sw(), clock));
check('Test 0.1.128 with 0.1.131 out → nudged', await nudgeFor(cid(), sw({ channel: 'test' }), clock));
check('…asking <update server>/<channel>/latest.json', asked.includes('beta/latest.json') && asked.includes('test/latest.json'));
check('equal version → not nudged', !(await nudgeFor(cid(), sw({ controller: { version: '0.1.130', latest: '0.1.130' } }), clock)));
check('newer than the channel (a dev build ahead) → not nudged', !(await nudgeFor(cid(), sw({ controller: { version: '0.1.140', latest: '0.1.130' } }), clock)));
check('garbage controller version → not nudged', !(await nudgeFor(cid(), sw({ controller: { version: 'dev', latest: '' } }), clock)) && !(await nudgeFor(cid(), sw({ controller: { version: '0.1.128-rc1' } }), clock)));
check('it has seen the new version already (its latest = the channel\'s) → not nudged', !(await nudgeFor(cid(), sw({ controller: { version: '0.1.128', latest: '0.1.130', available: true } }), clock)));
check(`older than ${NUDGE_MIN_CONTROLLER} (cannot read a check_now-only command) → not nudged`, !(await nudgeFor(cid(), sw({ controller: { version: '0.1.127', latest: '0.1.127' } }), clock)));
check('cloud updates off on the controller → not nudged', !(await nudgeFor(cid(), sw({ cloud_allowed: false }), clock)));
check('no software report (older controller) / unknown channel → not nudged', !(await nudgeFor(cid(), null, clock)) && !(await nudgeFor(cid(), sw({ channel: 'nightly' }), clock)));
check('a malformed controller id → not nudged', !(await nudgeFor('not-an-id', sw(), clock)));

console.log('\nlatest.json: any error → no nudge');
const bad: [string, Answer][] = [
  ['HTTP 500', { status: 500, body: manifest('0.1.130') }],
  ['HTTP 404', { status: 404, body: '' }],
  ['network error', { throws: true }],
  ['timeout', { slow: true }],
  ['not JSON', { body: '<html>' }],
  ['a JSON array', { body: '[1]' }],
  ['version garbage', { body: manifest('0.1.130; rm -rf /') }],
  ['version a number', { body: manifest(130) }],
  ['pre-release version', { body: manifest('0.1.130-rc.1') }],
  ['another channel\'s manifest', { body: manifest('0.1.130', 'stable') }],
  ['too big (over 64 KiB)', { body: JSON.stringify({ version: '0.1.130', notes: 'x'.repeat(70 * 1024) }) }],
];
for (const [name, a] of bad) {
  later();
  setLatest('beta', a);
  check(`${name} → no nudge`, !(await nudgeFor(cid(), sw(), clock)));
}

console.log('\ncache: latest.json at most every 5 minutes per channel');
later();
setLatest('beta', { body: manifest('0.1.130', 'beta') });
asked.length = 0;
await latestOnChannel('beta', clock); await latestOnChannel('beta', clock + 60_000); await latestOnChannel('beta', clock + 4 * 60_000);
check('three asks within 5 min → one fetch', asked.filter((a) => a === 'beta/latest.json').length === 1);
setLatest('beta', { body: manifest('0.1.135', 'beta') });
check('after 5 min it is fetched again', (await latestOnChannel('beta', clock + 5 * 60_000 + 1)) === '0.1.135');
later(); later(); // past the entry fetched at +5 min above
setLatest('beta', { status: 503 });
await latestOnChannel('beta', clock);
setLatest('beta', { body: manifest('0.1.130', 'beta') });
check('a failure is retried after a minute, not 5', (await latestOnChannel('beta', clock + 30_000)) === '' && (await latestOnChannel('beta', clock + 61_000)) === '0.1.130');
clock += 61_000;

console.log('\nKV: one nudge per controller per 30 minutes');
const one = cid();
check('first beat → nudged', await nudgeFor(one, sw(), clock));
check(`KV updnudge:<controller id> kept ${NUDGE_GAP_S} s`, kv.has('updnudge:' + one) && (process.env.KV_BACKEND !== 'kv' || Math.abs((kvExp.get('updnudge:' + one) ?? 0) - (Math.floor(Date.now() / 1000) + NUDGE_GAP_S)) <= 2));
check('the next beats within 30 min → not nudged', !(await nudgeFor(one, sw(), clock + 60_000)) && !(await nudgeFor(one, sw(), clock + 120_000)));
check('another controller is not held back by it', await nudgeFor(cid(), sw(), clock));
kv.delete('updnudge:' + one); kvExp.delete('updnudge:' + one); // the 30 minutes ran out
check('after 30 min → nudged again', await nudgeFor(one, sw(), clock + 120_000));
if (process.env.KV_BACKEND === 'kv') {
  kvPutFails = true;
  check('KV cannot remember the nudge → no nudge', !(await nudgeFor(cid(), sw(), clock)));
  kvPutFails = false;
}

console.log('\nStable (STAGE-1 N5): the group hash is the controller\'s, byte for byte');
// computed with the Go rolloutGroup of controller/rollout_stage.go (go run, same formula)
const GO: [string, string, number][] = [
  ['0000000000000000000000000000000000000000000000000000000000000001', '0.1.130', 75],
  ['b136fb5aa0c4e1f2d3a4b5c6d7e8f90112233445566778899aabbccddeeff00', '0.1.130', 12],
  ['ffffffffffffffffffffffffffffffff', '0.1.131', 58],
  ['0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', '1.2.3', 17],
];
for (const [id, v, g] of GO) check(`rolloutGroup(${id.slice(0, 8)}…, ${v}) = ${g} (Go)`, (await rolloutGroup(id, v)) === g);

// the release: signed with a throw-away RSA key; the cloud has only the public half
const rsa = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
const spki = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('spki', rsa.publicKey))));
const PEM = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----\n`;
process.env.PG_RELEASE_PUBKEY = PEM;
const VER = '0.1.130';
const T0 = Math.floor(clock / 1000);
const D = 86_400;
const stagedM = (o: Record<string, unknown> = {}) => ({ channel: 'stable', version: VER, artifacts: {}, rollout: { v: 1, mode: 'staged', published: T0 - 3600, urgent: false,
  phases: [{ pct: 5, at: T0 - 3600 }, { pct: 25, at: T0 + 3 * D }, { pct: 100, at: T0 + 7 * D }] }, ...o });
async function release(m: unknown, how: 'ok' | 'nosig' | 'tamper' = 'ok') {
  const text = JSON.stringify(m);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', rsa.privateKey, new TextEncoder().encode(text)));
  stableFiles['stable/latest.json'] = how === 'tamper' ? text.replace('"pct":5', '"pct":99') : text;
  if (how === 'nosig') delete stableFiles['stable/latest.json.sig']; else stableFiles['stable/latest.json.sig'] = sig;
  forgetRelease();
}
const HOLD = 'rollout:hold:stable';
const setHold = (version: string, held: boolean, delay_s = 0) => put(HOLD, { v: 1, version, held, since: T0, delay_s, reason: 'test', by: 'admin', resumed_at: 0, resume_f: 0, file: true });
const noHold = () => { kv.delete(HOLD); kvExp.delete(HOLD); };
// a fresh controller id whose group for VER satisfies `ok`
let sn = 0;
async function idIn(ok: (g: number) => boolean): Promise<string> {
  for (;;) { const id = (++sn).toString(16).padStart(64, 'c'); if (ok(await rolloutGroup(id, VER))) return id; }
}
const st = (o: Record<string, unknown> = {}) => sw({ channel: 'stable', controller: { version: '0.1.128', latest: '0.1.128' }, ...o });
const P1 = (g: number) => g <= 5, P2 = (g: number) => g > 5 && g <= 25, P3 = (g: number) => g > 25;

console.log('\nStable staged: only the open phase');
await release(stagedM());
noHold();
asked.length = 0;
check('group inside phase 1 (<= 5 %), lagging → nudged', await nudgeFor(await idIn(P1), st(), clock));
check('…from the signed manifest (latest.json + .sig asked)', asked.includes('stable/latest.json') && asked.includes('stable/latest.json.sig'));
check('group in phase 2 (not open yet) → not nudged', !(await nudgeFor(await idIn(P2), st(), clock)));
check('group in phase 3 → not nudged', !(await nudgeFor(await idIn(P3), st(), clock)));
check('phase 2 open (+3 days) → that group nudged', await nudgeFor(await idIn(P2), st(), clock + (3 * D + 60) * 1000));
check('…phase 3 still not', !(await nudgeFor(await idIn(P3), st(), clock + (3 * D + 60) * 1000)));
check('everyone open (+7 days) → phase-3 group nudged', await nudgeFor(await idIn(P3), st(), clock + (7 * D + 60) * 1000));
check('it has seen the release already (latest = release) → not nudged', !(await nudgeFor(await idIn(P1), st({ controller: { version: '0.1.128', latest: VER, available: true } }), clock)));
check('equal / newer version → not nudged', !(await nudgeFor(await idIn(P1), st({ controller: { version: VER, latest: VER } }), clock)) && !(await nudgeFor(await idIn(P1), st({ controller: { version: '0.1.131', latest: '0.1.131' } }), clock)));
check(`older than ${NUDGE_MIN_CONTROLLER} / cloud updates off → not nudged`, !(await nudgeFor(await idIn(P1), st({ controller: { version: '0.1.127', latest: '0.1.127' } }), clock)) && !(await nudgeFor(await idIn(P1), st({ cloud_allowed: false }), clock)));
check('groupOpen walks phases by time, like Go (an unsorted schedule)', groupOpen({ version: VER, published: 0, mode: 'staged', urgent: false, phases: [{ pct: 100, at: 200 }, { pct: 10, at: 100 }] }, 0, 150, 10) && !groupOpen({ version: VER, published: 0, mode: 'staged', urgent: false, phases: [{ pct: 100, at: 200 }, { pct: 10, at: 100 }] }, 0, 150, 11));

console.log('\nStable: phase 0 and the hold');
check('phase 0 (early from rolloutCommandFor), group in phase 3 → nudged', await nudgeFor(await idIn(P3), st(), clock, true));
setHold(VER, true);
check('hold of the release → phase-1 group not nudged', !(await nudgeFor(await idIn(P1), st(), clock)));
check('hold of the release → phase 0 not nudged either', !(await nudgeFor(await idIn(P3), st(), clock, true)));
check('hold of the release → not even at +7 days', !(await nudgeFor(await idIn(P3), st(), clock + (8 * D) * 1000)));
setHold('0.1.129', true);
check('a hold of an older release says nothing about this one → phase-1 group nudged', await nudgeFor(await idIn(P1), st(), clock));
setHold(VER, false, 2 * D);
check('resumed with delay_s 2 days: phase 1 not open now', !(await nudgeFor(await idIn(P1), st(), clock)));
check('…phase 1 open after the delay', await nudgeFor(await idIn(P1), st(), clock + (2 * D) * 1000));
check('…phase 2 not at +3 days (shifted to +5)', !(await nudgeFor(await idIn(P2), st(), clock + (3 * D + 60) * 1000)));
check('…phase 2 at +5 days', await nudgeFor(await idIn(P2), st(), clock + (5 * D + 60) * 1000));
put(HOLD, '{kapot');
check('a hold record that is broken JSON → nobody nudged (fail closed)', !(await nudgeFor(await idIn(P1), st(), clock)) && !(await nudgeFor(await idIn(P3), st(), clock, true)));
put(HOLD, { v: 1, version: VER, held: 'true', since: T0, delay_s: 0 });
check('a hold with held:"true" (a string) → nobody nudged', !(await nudgeFor(await idIn(P1), st(), clock)));
put(HOLD, { v: 1, version: VER, held: false, since: T0, delay_s: '0' });
check('a hold with delay_s as a string → nobody nudged', !(await nudgeFor(await idIn(P1), st(), clock)));
put(HOLD, { v: 2, version: VER, held: false, since: T0, delay_s: 0 });
check('a hold with v:2 → nobody nudged', !(await nudgeFor(await idIn(P1), st(), clock)));
noHold();
const lim = await idIn(P1);
check('30-minute limit holds on Stable too: first nudged', await nudgeFor(lim, st(), clock));
check('…the next beat not', !(await nudgeFor(lim, st(), clock + 60_000)));

console.log('\nStable immediate: like Beta, unless held');
await release(stagedM({ rollout: { v: 1, mode: 'immediate', published: T0, urgent: true, phases: [{ pct: 100, at: T0 }] } }));
check('immediate release, phase-3 group lagging → nudged', await nudgeFor(await idIn(P3), st(), clock));
setHold(VER, true);
check('immediate release held → not nudged', !(await nudgeFor(await idIn(P3), st(), clock)));
noHold();

console.log('\nStable: no trustworthy release → nobody');
const noRelease: [string, () => Promise<void>][] = [
  ['no latest.json (404)', async () => { delete stableFiles['stable/latest.json']; delete stableFiles['stable/latest.json.sig']; forgetRelease(); }],
  ['no .sig', () => release(stagedM(), 'nosig')],
  ['a tampered manifest (signature does not fit)', () => release(stagedM(), 'tamper')],
  ['no rollout block', () => release({ ...stagedM(), rollout: undefined })],
  ['a rollout block that does not read (pct 500)', () => release(stagedM({ rollout: { v: 1, mode: 'staged', published: T0, urgent: false, phases: [{ pct: 500, at: T0 - 10 }] } }))],
  ['no release key on the cloud', async () => { process.env.PG_RELEASE_PUBKEY = ''; await release(stagedM()); }],
];
for (const [name, set] of noRelease) {
  await set();
  check(`${name} → phase-1 group not nudged, phase 0 neither`, !(await nudgeFor(await idIn(P1), st(), clock)) && !(await nudgeFor(await idIn(P1), st(), clock, true)));
}
process.env.PG_RELEASE_PUBKEY = PEM;
await release(stagedM());

console.log('\nover the heartbeat');
const SITE = 'https://powerguardian.cloud';
const unb = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
type Cmd = Record<string, unknown>;
async function verifyCmd(token: unknown): Promise<Cmd | null> {
  if (typeof token !== 'string' || !token.startsWith(UPD_PREFIX)) return null;
  const i = token.lastIndexOf('.');
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(PUBKEY), (c) => c.charCodeAt(0)), { name: 'Ed25519' }, false, ['verify']);
  if (!(await crypto.subtle.verify({ name: 'Ed25519' }, key, unb(token.slice(i + 1)), new TextEncoder().encode(token.slice(0, i))))) return null;
  return JSON.parse(new TextDecoder().decode(unb(token.slice(UPD_PREFIX.length, i))));
}
const CB = 'b'.repeat(64), CS = await idIn(P3), CF = await idIn(P3), CI = await idIn(P1);
const BETA = lic('nudge-beta', 'nina@n.test', { site_name: 'Beta box', claimed_by: CB });
const STABLE = lic('nudge-stable', 'nina@n.test', { site_name: 'Stable box', claimed_by: CS });
const FOUNDER = lic('nudge-founder', 'admin@powerguardian.cloud', { plan: 'founder', site_name: 'Roy HQ', claimed_by: CF });
const INPHASE = lic('nudge-inphase', 'nina@n.test', { site_name: 'Early group', claimed_by: CI });
seed(BETA, STABLE, FOUNDER, INPHASE);
const beat = async (lc: ReturnType<typeof lic>, cid: string, software: unknown) => {
  const s = get('sitestatus:' + lc.id); if (s) { s.received_at -= 60_000; put('sitestatus:' + lc.id, s); }
  const r = await heartbeat(new Request(SITE + '/api/cloud/heartbeat', { method: 'POST', headers: { authorization: 'Bearer ' + lc.token, 'content-type': 'application/json' },
    body: JSON.stringify({ controller_id: cid, site_name: 'x', devices: [], software }) }));
  return { status: r.status, ...(await r.json()) } as { status: number; command?: string };
};
const raw = (o: Record<string, unknown> = {}) => ({
  v: 1, controller: { version: '0.1.128', latest: '0.1.128', available: false }, os: { version: '', latest: '', available: false },
  channel: 'beta', channels: ['stable', 'beta'], auto_update: false, window: null, cloud_allowed: true, checked_at: 1, blocked: '', applied_seq: 3, ...o,
});
let hb = await beat(BETA, CB, raw());
const c = await verifyCmd(hb.command);
check('a lagging Beta controller gets a signed command with check_now: true', hb.status === 200 && !!c && c.check_now === true);
check('…bound to it, nothing else in it (no desired, no request), seq = its applied_seq', !!c && c.controller_id === CB && c.site_id === BETA.id && !('desired' in c) && !('request' in c) && c.seq === 3);
hb = await beat(BETA, CB, raw());
check('the next beat: no command (30-minute gap)', hb.status === 200 && !('command' in hb));
hb = await beat(STABLE, CS, raw({ channel: 'stable' }));
check('a Stable controller behind, its group not in the open phase: no command', hb.status === 200 && !('command' in hb));
hb = await beat(INPHASE, CI, raw({ channel: 'stable' }));
const ci = await verifyCmd(hb.command);
check('a Stable controller behind, its group in the open phase: check_now, no version, no desired/request', !!ci && ci.check_now === true && !('desired' in ci) && !('request' in ci) && !('version' in ci) && ci.rollout === undefined);
hb = await beat(FOUNDER, CF, raw({ channel: 'stable' }));
const cf = await verifyCmd(hb.command);
check('ADMIN_EMAIL\'s founder site (phase 0), group outside the phase: check_now + rollout.early', !!cf && cf.check_now === true && (cf.rollout as { early?: boolean })?.early === true);
setHold(VER, true);
kv.delete('updnudge:' + CF); kvExp.delete('updnudge:' + CF); kv.delete('updnudge:' + CI); kvExp.delete('updnudge:' + CI);
const ch1 = await verifyCmd((await beat(FOUNDER, CF, raw({ channel: 'stable' }))).command);
const ch2 = await verifyCmd((await beat(INPHASE, CI, raw({ channel: 'stable' }))).command);
check('during a hold: the founder and the in-phase site get the hold, no check_now', !!ch1 && !!ch2 && !('check_now' in ch1) && !('check_now' in ch2) && (ch1.rollout as { held?: boolean })?.held === true && (ch2.rollout as { held?: boolean })?.held === true);
noHold();

// never nudge into Stable: a command that moves a lagging Beta controller to Stable carries no check_now
const CM = '9'.repeat(64);
const MOVE = lic('nudge-move', 'nina@n.test', { site_name: 'Moving box', claimed_by: CM });
seed(MOVE);
await beat(MOVE, CM, raw()); // first beat: stores the status (and gets its nudge)
kv.delete('updnudge:' + CM); kvExp.delete('updnudge:' + CM);
await putDesired(MOVE.id, { seq: 4, desired: { channel: 'stable' }, claimed_by: CM, at: Date.now() });
hb = await beat(MOVE, CM, raw());
const mv = await verifyCmd(hb.command);
check('a command that moves a lagging Beta controller to Stable has no check_now', !!mv && (mv.desired as { channel?: string })?.channel === 'stable' && !('check_now' in mv));
check('…and no nudge was spent on it (KV untouched)', !kv.has('updnudge:' + CM));
await putDesired(MOVE.id, { seq: 5, desired: { channel: 'test' }, claimed_by: CM, at: Date.now() });
hb = await beat(MOVE, CM, raw());
const mt = await verifyCmd(hb.command);
// a command that keeps a Stable controller on Stable (desired.channel 'stable', e.g. auto-update changed) is no move
const CKI = await idIn(P1), CKO = await idIn(P3);
const KIN = lic('nudge-keep-in', 'nina@n.test', { site_name: 'Keep in', claimed_by: CKI });
const KOUT = lic('nudge-keep-out', 'nina@n.test', { site_name: 'Keep out', claimed_by: CKO });
seed(KIN, KOUT);
await beat(KIN, CKI, raw({ channel: 'stable' })); await beat(KOUT, CKO, raw({ channel: 'stable' }));
for (const id of [CKI, CKO]) { kv.delete('updnudge:' + id); kvExp.delete('updnudge:' + id); }
await putDesired(KIN.id, { seq: 4, desired: { channel: 'stable', auto_update: true }, claimed_by: CKI, at: Date.now() });
await putDesired(KOUT.id, { seq: 4, desired: { channel: 'stable', auto_update: true }, claimed_by: CKO, at: Date.now() });
const kin = await verifyCmd((await beat(KIN, CKI, raw({ channel: 'stable' }))).command);
const kout = await verifyCmd((await beat(KOUT, CKO, raw({ channel: 'stable' }))).command);
check('Stable controller, desired.channel stable, group in the open phase → desired + check_now', !!kin && (kin.desired as { channel?: string })?.channel === 'stable' && kin.check_now === true);
check('Stable controller, desired.channel stable, group outside the open phase → desired, no check_now', !!kout && (kout.desired as { channel?: string })?.channel === 'stable' && !('check_now' in kout));
check('a move to Test while lagging may still carry check_now', !!mt && (mt.desired as { channel?: string })?.channel === 'test' && mt.check_now === true);

done();
