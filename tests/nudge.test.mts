// UPD-NUDGE (site side): the heartbeat command says check_now to a controller that lags its Test/Beta channel, never on
// Stable (until STAGE-1), at most once per 30 minutes per controller, and never on any doubt (fail closed).
// Run: npx tsx tests/nudge.test.mts      (KV_BACKEND=d1: the same against D1)
import { kv, kvExp, get, put, seed, lic, check, done, PUBKEY } from './harness.mts';

const { nudgeFor, versionOlder, latestOnChannel, NUDGE_CHANNELS, NUDGE_GAP_S, NUDGE_MIN_CONTROLLER } = await import('../app/lib/nudge.ts');
const { parseSoftware, putDesired, UPD_PREFIX } = await import('../app/lib/updates.ts');
const { POST: heartbeat } = await import('../app/api/cloud/heartbeat/route.ts');

// ---- the update server: what each channel's latest.json answers, and what was asked
const UPD = 'https://updates.powerguardian.cloud/';
type Answer = { status?: number; body?: string; throws?: boolean; slow?: boolean };
const answers: Record<string, Answer> = {};
const asked: string[] = [];
let kvPutFails = false;
const harnessFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
  const u = String(url);
  if (u.startsWith(UPD)) {
    const ch = u.slice(UPD.length).split('/')[0];
    asked.push(u.slice(UPD.length));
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

console.log('\nnever on Stable (until STAGE-1, planning/stage-1/DESIGN.md §7)');
check('NUDGE_CHANNELS is exactly test + beta', JSON.stringify([...NUDGE_CHANNELS].sort()) === '["beta","test"]' && !(NUDGE_CHANNELS as string[]).includes('stable'));
setLatest('stable', { body: manifest('9.9.9', 'stable') });
setLatest('beta', { body: manifest('0.1.130', 'beta') });
setLatest('test', { body: manifest('0.1.131', 'test') });
asked.length = 0;
check('a Stable controller far behind is never nudged', !(await nudgeFor(cid(), sw({ channel: 'stable', controller: { version: '0.1.128', latest: '0.1.128' } }), clock)));
check('…and Stable\'s latest.json is not even asked', !asked.some((a) => a.startsWith('stable/')));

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
const CB = 'b'.repeat(64), CS = 'f'.repeat(64);
const BETA = lic('nudge-beta', 'nina@n.test', { site_name: 'Beta box', claimed_by: CB });
const STABLE = lic('nudge-stable', 'nina@n.test', { site_name: 'Stable box', claimed_by: CS });
seed(BETA, STABLE);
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
check('a Stable controller behind: no command', hb.status === 200 && !('command' in hb));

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
check('a move to Test while lagging may still carry check_now', !!mt && (mt.desired as { channel?: string })?.channel === 'test' && mt.check_now === true);

done();
