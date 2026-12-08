// STAGE-1 N4 (site side): the cloud counts how a staged stable release goes, pauses it when too many controllers do not
// come back (and tells the update server and Roy), shows it to the admin, and gives phase 0 only to ADMIN_EMAIL's sites.
// Run: npx tsx tests/rollout.test.mts      (KV_BACKEND=d1: the same against D1)
import { kv, mails, get, put, seed, lic, check, done } from './harness.mts';
import { createSession } from '../app/lib/session.ts';

process.env.PG_UPDATE_BASE_URL = 'http://127.0.0.1:9';
process.env.HOLD_TOKEN = 'hold-secret';
// the release key: a throw-away RSA pair (the real one is offline); the cloud only ever has the public half
const rsa = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
const toB64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : b)));
const spki = toB64(await crypto.subtle.exportKey('spki', rsa.publicKey));
process.env.PG_RELEASE_PUBKEY = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----\n`;
const sign = async (data: string) => new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', rsa.privateKey, new TextEncoder().encode(data)));

const R = await import('../app/lib/rollout.ts');
const { parseSoftware } = await import('../app/lib/updates.ts');
const { POST: heartbeat } = await import('../app/api/cloud/heartbeat/route.ts');
const { POST: releasePost } = await import('../app/api/cloud/release/route.ts');
const { POST: adminPost } = await import('../app/api/admin/rollout/route.ts');
const { UPD_PREFIX } = await import('../app/lib/updates.ts');

const SITE = 'https://powerguardian.cloud';
const NOW = Math.floor(Date.now() / 1000);
const VER = '0.1.130';

// ---- the update server: signed latest.json (+ tampering), and the hold PUTs it receives
let manifest = '', manifestSig = new Uint8Array(), holdPuts: any[] = [], holdStatus = 200;
const harnessFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1:9/')) {
    const p = u.slice('http://127.0.0.1:9/'.length);
    if (p === 'stable/latest.json') return manifest ? new Response(manifest) : new Response('', { status: 404 });
    if (p === 'stable/latest.json.sig') return manifestSig.length ? new Response(manifestSig) : new Response('', { status: 404 });
    if (p === '_rollout/hold/stable' && init.method === 'PUT') {
      holdPuts.push({ auth: (init.headers as any).authorization, body: JSON.parse(String(init.body)) });
      return new Response('{}', { status: holdStatus });
    }
    return new Response('', { status: 404 });
  }
  return harnessFetch(url, init);
}) as typeof fetch;

const staged = (over: any = {}) => ({ channel: 'stable', version: VER, artifacts: {}, rollout: { v: 1, mode: 'staged', published: NOW - 3600, urgent: false,
  phases: [{ pct: 5, at: NOW - 3600 }, { pct: 25, at: NOW - 3600 + 3 * 86_400 }, { pct: 100, at: NOW - 3600 + 7 * 86_400 }] }, ...over });
async function publish(m: unknown, tamper = false) {
  manifest = JSON.stringify(m); manifestSig = await sign(manifest);
  if (tamper) manifest = manifest.replace('"pct":5', '"pct":99');
  R.forgetRelease();
}

console.log('the signed release');
await publish(staged());
let rel = await R.currentRelease();
check('a signed staged manifest is read: version, 3 phases, not urgent', rel?.version === VER && rel.phases.length === 3 && rel.mode === 'staged' && !rel.urgent);
await publish(staged(), true);
check('an altered manifest (signature does not fit) → no release at all', (await R.currentRelease()) === null);
manifest = JSON.stringify(staged()); manifestSig = new Uint8Array(); R.forgetRelease();
check('a missing .sig → no release', (await R.currentRelease()) === null);
await publish({ ...staged(), rollout: undefined }); check('a stable manifest without a rollout block → no release (fail closed)', (await R.currentRelease()) === null);
await publish(staged({ rollout: { v: 1, mode: 'staged', published: NOW, urgent: false, phases: [{ pct: 500, at: NOW }] } })); check('a phase with pct 500 → no release', (await R.currentRelease()) === null);
const keep = process.env.PG_RELEASE_PUBKEY; process.env.PG_RELEASE_PUBKEY = '';
await publish(staged()); check('no release key set → no release (the cloud never trusts an unchecked manifest)', (await R.currentRelease()) === null);
process.env.PG_RELEASE_PUBKEY = keep; await publish(staged());

console.log('\nsoftware.rollout parsing');
const sw = (ro: unknown) => parseSoftware({ v: 1, controller: { version: '0.1.129', latest: VER, available: true }, os: { version: '', latest: '', available: false }, channel: 'stable', channels: ['stable'], auto_update: true,
  window: null, cloud_allowed: true, checked_at: 1, blocked: '', applied_seq: 0, ...(ro === undefined ? {} : { rollout: ro }) })!;
check('a good report is kept field by field', JSON.stringify(sw({ version: VER, group: 63, state: 'installing', at: 5, from: '0.1.129', extra: 1 }).rollout) === JSON.stringify({ version: VER, group: 63, state: 'installing', at: 5, from: '0.1.129' }));
check('none / group 0 or 101 / unknown state / bad version → null', [undefined, null, 'x', { version: VER, group: 0, state: 'done' }, { version: VER, group: 101, state: 'done' }, { version: VER, group: 5, state: 'weird' }, { version: 'v1', group: 5, state: 'done' }]
  .every((x) => sw(x).rollout === null));

console.log('\nfolding beats into a controller record, and the counts');
const ro = (state: string, over: any = {}) => ({ version: VER, group: 7, state, at: 1, from: '0.1.129', ...over }) as any;
let rec = R.foldBeat(null, 'HP', ro('waiting'), false, 1000);
check('waiting: not tried', rec.first_installing === 0 && rec.first_running === 0 && R.tally([rec], 1000).tried === 0);
rec = R.foldBeat(rec, 'HP', ro('installing'), false, 1100);
check('installing: tried, not failed yet', R.tally([rec], 1100).tried === 1 && R.tally([rec], 1100).failed === 0 && R.tally([rec], 1100).installing === 1);
check('…20 min of silence → did not come back', R.tally([rec], 1100 + R.NOT_BACK_S + 1).notBack === 1 && R.tally([rec], 1100 + R.NOT_BACK_S - 1).notBack === 0);
check('…the silence shows the site name', R.tally([rec], 1100 + R.NOT_BACK_S + 1).bad[0].site === 'HP');
const back = R.foldBeat(rec, 'HP', ro('done'), true, 2500);
check('it came back (running the release) → not "not back", succeeded after 5 min', R.tally([back], 9999).notBack === 0 && R.tally([back], 2500 + 60).succeeded === 0 && R.tally([back], 2500 + R.SUCCESS_S).succeeded === 1);
const wentBack = R.foldBeat(back, 'HP', ro('rolled_back'), false, 3000);
check('running it and then back on the old version → failed (crash-loop fallback)', R.tally([wentBack], 3001).failed === 1);
const silentBack = R.foldBeat(back, 'HP', ro('done'), false, 3000);
check('the version alone going back counts too', R.tally([silentBack], 3001).failed === 1);
check('failed state reported by itself → failed', R.tally([R.foldBeat(null, 'X', ro('failed'), false, 5)], 6).failed === 1);
check('a controller waiting for power (eligible) is not an attempt', R.tally([R.foldBeat(null, 'X', ro('eligible'), false, 5)], 99_999).tried === 0);

console.log('\nthe stop rule');
const t = (tried: number, failed: number, notBack = 0) => R.shouldStop({ tried, failed, notBack });
check('A=5: one failure no, two yes', !t(5, 1) && t(5, 2));
check('A=19: two failures yes (a pattern), A=0 no', t(19, 2) && !t(0, 0));
check('A=100: 2 failures (2 %) no, 3 (3 %) yes', !t(100, 2) && t(100, 3));
check('A=20: 1 failure (5 %) already stops', t(20, 1));
check('A=1000: 20 failures (2 %) no, 21 yes; a not-back counts like a failure', !t(1000, 20) && t(1000, 21) && t(1000, 0, 21) && t(5, 1, 1));

console.log('\nheartbeats: one controller of the staged release at a time');
const SES = (n: number) => n.toString(16).padStart(64, 'a');
const lics: any[] = [];
const mk = (n: number, email = 'c' + n + '@x.test') => { const l = lic('ro' + n, email, { site_name: 'Site ' + n, claimed_by: SES(n) }); lics.push(l); return l; };
const sites = Array.from({ length: 30 }, (_, i) => mk(i + 1));
seed(...sites);
const beat = async (l: any, cid: string, ctlVersion: string, rep: unknown) => {
  const s = get('sitestatus:' + l.id); if (s) { s.received_at -= 60_000; put('sitestatus:' + l.id, s); }
  const r = await heartbeat(new Request(SITE + '/api/cloud/heartbeat', { method: 'POST', headers: { authorization: 'Bearer ' + l.token, 'content-type': 'application/json' },
    body: JSON.stringify({ controller_id: cid, site_name: l.site_name, controller_version: ctlVersion, devices: [], software: { v: 1, controller: { version: ctlVersion, latest: VER, available: true }, os: { version: '', latest: '', available: false },
      channel: 'stable', channels: ['stable'], auto_update: true, window: null, cloud_allowed: true, checked_at: 1, blocked: '', applied_seq: 0, ...(rep ? { rollout: rep } : {}) } }) }));
  return { status: r.status, ...(await r.json()) } as any;
};
const minutePasses = () => { for (const k of [...kv.keys()]) if (k.startsWith("rl:rollout:eval:")) kv.delete(k); }; // the evaluation runs at most once a minute
const cmdOf = (hb: any) => hb.command ? JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(hb.command.slice(UPD_PREFIX.length, hb.command.lastIndexOf('.')).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))) : null;

let hb = await beat(sites[0], SES(1), '0.1.129', { version: VER, group: 3, state: 'installing', at: NOW, from: '0.1.129' });
check('a beat with software.rollout is stored under rollout:stable:<version>:<controller id>', hb.status === 200 && !!kv.get(`rollout:stable:${VER}:${SES(1)}`));
check('…nothing paused after one install', !kv.has('rollout:hold:stable') && holdPuts.length === 0);
await beat(sites[1], SES(2), '0.1.129', null);
await beat(sites[3], SES(4), '0.1.129', { version: '0.1.999', group: 3, state: 'failed', at: NOW, from: '0.1.129' });
check('a report about a version the signed manifest does not name is ignored (no record, no pause)', ![...kv.keys()].some((k) => k.includes('0.1.999')));
check('a beat without rollout leaves no record', !kv.has(`rollout:stable:${VER}:${SES(2)}`));

// an unreachable controller: first_installing long ago, no beat since
const old = JSON.parse(kv.get(`rollout:stable:${VER}:${SES(1)}`)!); old.first_installing = NOW - 3000; old.last_beat = NOW - 2400; put(`rollout:stable:${VER}:${SES(1)}`, old);
check('controller 1 has not been heard of for 40 min since installing → counted as not back', R.tally([old], NOW).notBack === 1);
holdPuts = []; mails.length = 0;
minutePasses();
// a second one fails by itself: this is the pattern (A < 20, F = 2) and the beat must pause the rollout
hb = await beat(sites[2], SES(3), '0.1.129', { version: VER, group: 9, state: 'rolled_back', at: NOW, from: '0.1.129' });
// the second beat above carried rolled_back with no installing seen: it is F (it said so) but a controller that never tried does not count as tried
let hold = get('rollout:hold:stable');
check('one not-back + one self-reported failure (A<20): the rollout pauses itself', !!hold?.held && hold.version === VER && hold.by === 'auto');
check('the update server got the hold (Bearer HOLD_TOKEN, version, held, reason)', holdPuts.length === 1 && holdPuts[0].auth === 'Bearer hold-secret' && holdPuts[0].body.held === true && holdPuts[0].body.version === VER && /did not come back/.test(holdPuts[0].body.reason) && hold.file === true);
check('Roy got a mail with the site names', mails.length === 1 && mails[0].to === 'admin@powerguardian.cloud' && /paused/i.test(mails[0].subject) && /Site 1/.test(mails[0].text) && /Site 3/.test(mails[0].text));

console.log('\nthe command: hold reaches every controller');
hb = await beat(sites[5], SES(6), '0.1.129', { version: VER, group: 40, state: 'waiting', at: NOW, from: '' });
let cmd = cmdOf(hb);
check('the next beat of ANY controller carries rollout {version, held:true} in its signed command', cmd?.rollout?.version === VER && cmd.rollout.held === true && cmd.rollout.early === undefined && cmd.typ === 'upd');
check('a second failure does not pause twice (still one PUT, one mail)', holdPuts.length === 1 && mails.length === 1);

console.log('\nphase 0 (early) and the hold');
const FOUNDER = lic('rofounder', 'admin@powerguardian.cloud', { plan: 'founder', site_name: 'Roy HQ', claimed_by: SES(90) });
const FKID = lic('rokid', 'admin@powerguardian.cloud', { plan: 'founder', minted_from: 'rofounder', site_name: 'Roy lab', claimed_by: SES(91) });
const OTHERF = lic('rootherf', 'someone@else.test', { plan: 'founder', site_name: 'Other founder', claimed_by: SES(92) });
seed(FOUNDER, FKID, OTHERF);
hb = await beat(FOUNDER, SES(90), '0.1.129', { version: VER, group: 1, state: 'held', at: NOW, from: '' });
check('while held, even Roy\'s own site gets the hold and NO early', cmdOf(hb)?.rollout?.held === true && cmdOf(hb).rollout.early === undefined);
// Roy resumes (below) — here simulate the hold gone to test early
const heldSave = kv.get('rollout:hold:stable')!; kv.delete('rollout:hold:stable');
hb = await beat(FOUNDER, SES(90), '0.1.129', { version: VER, group: 1, state: 'waiting', at: NOW, from: '' });
check('no hold: the founder licence of ADMIN_EMAIL gets early:true for the release the signed manifest names', cmdOf(hb)?.rollout?.version === VER && cmdOf(hb).rollout.early === true && !cmdOf(hb).rollout.held);
hb = await beat(FKID, SES(91), '0.1.129', { version: VER, group: 2, state: 'waiting', at: NOW, from: '' });
check('a site minted from it (its root runs) gets early too', cmdOf(hb)?.rollout?.early === true);
hb = await beat(OTHERF, SES(92), '0.1.129', { version: VER, group: 3, state: 'waiting', at: NOW, from: '' });
check('another e-mail\'s founder licence is NOT phase 0', cmdOf(hb)?.rollout === undefined);
hb = await beat(sites[6], SES(7), '0.1.129', { version: VER, group: 3, state: 'waiting', at: NOW, from: '' });
check('an ordinary customer gets nothing at all', !hb.command);
hb = await beat(sites[7], SES(8), '0.1.129', null);
check('…also without a rollout report', !hb.command);
await publish(staged({ rollout: { v: 1, mode: 'immediate', published: NOW, urgent: false, phases: [{ pct: 100, at: NOW }] } }));
hb = await beat(FOUNDER, SES(90), '0.1.129', null);
check('an immediate release has no phase 0 (nothing to be early for)', cmdOf(hb)?.rollout === undefined);
await publish(staged(), true);
hb = await beat(FOUNDER, SES(90), '0.1.129', null);
check('a tampered manifest → no early, ever', cmdOf(hb)?.rollout === undefined);
await publish(staged());
kv.set('rollout:hold:stable', heldSave);

console.log('\nadmin: pause / resume');
const adm = await createSession('admin@powerguardian.cloud'), someone = await createSession('c1@x.test');
const grant = async (sid: string) => put('stepup:' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('pg step-up|' + sid)))].map((x) => x.toString(16).padStart(2, '0')).join(''), '1');
const act = async (cookie: string | null, body: unknown, o: { origin?: string; ct?: string } = {}) => {
  const r = await adminPost(new Request(SITE + '/api/admin/rollout', { method: 'POST', headers: { 'content-type': o.ct ?? 'application/json', origin: o.origin ?? SITE, ...(cookie ? { cookie: 'pg_session=' + cookie } : {}) }, body: JSON.stringify(body) }));
  return { status: r.status, ...(await r.json().catch(() => ({}))) } as any;
};
check('no session → 401, a customer session → 401, another origin → 403, not JSON → 415',
  (await act(null, { action: 'resume', version: VER })).status === 401 && (await act(someone, { action: 'resume', version: VER })).status === 401
  && (await act(adm, { action: 'resume', version: VER }, { origin: 'https://evil.example' })).status === 403 && (await act(adm, { action: 'resume', version: VER }, { ct: 'text/plain' })).status === 415);
check('bad action / missing version → 400', (await act(adm, { action: 'stop', version: VER })).status === 400 && (await act(adm, { action: 'resume' })).status === 400);
let r = await act(adm, { action: 'resume', version: VER });
check('resume without a passed step-up → 403 step_up, still paused', r.status === 403 && r.error === 'step_up' && get('rollout:hold:stable').held === true);
await grant(adm);
r = await act(adm, { action: 'resume', version: '0.1.99' });
check('a stale screen (other version) → 409, step-up not used up', r.status === 409 && get('rollout:hold:stable').held === true);
const before = Math.floor(Date.now() / 1000);
const h0 = get('rollout:hold:stable'); h0.since = before - 7200; put('rollout:hold:stable', h0); // paused for two hours
holdPuts = [];
r = await act(adm, { action: 'resume', version: VER });
hold = get('rollout:hold:stable');
check('resume: held false, delay_s = the length of the pause (about 2 h), the update server told', r.status === 200 && hold.held === false && hold.delay_s >= 7200 && hold.delay_s < 7300 && holdPuts.length === 1 && holdPuts[0].body.held === false && holdPuts[0].body.delay_s === hold.delay_s);
check('…the step-up was used up', (await act(adm, { action: 'pause', version: VER })).error === 'step_up');
hb = await beat(sites[9], SES(10), '0.1.129', { version: VER, group: 50, state: 'waiting', at: NOW, from: '' });
cmd = cmdOf(hb);
check('after resume the command still carries the delay (no held) so the phases are shifted', cmd?.rollout?.version === VER && cmd.rollout.delay_s === hold.delay_s && cmd.rollout.held === undefined);
check('…and the old failures do not stop it again at once', get('rollout:hold:stable').held === false && holdPuts.length === 1);
check('resume is in the audit log', [...kv.keys()].some((k) => k.startsWith("audit:") && /rollout\.resume/.test(kv.get(k)!)));
await grant(adm);
r = await act(adm, { action: 'pause', version: VER });
hold = get('rollout:hold:stable');
check('Roy can pause by hand: held, by admin, delay kept', r.status === 200 && hold.held === true && hold.by === 'admin' && hold.delay_s >= 7200);
await grant(adm);
check('pausing a paused rollout → 409', (await act(adm, { action: 'pause', version: VER })).status === 409);
await grant(adm); holdStatus = 500; holdPuts = [];
await act(adm, { action: 'resume', version: VER });
check('the update server refusing the hold is not fatal: the cloud still holds/resumes, and says the file was not written', get('rollout:hold:stable').held === false && get('rollout:hold:stable').file === false);
holdStatus = 200;

console.log('\nfailures after a resume stop it again');
const fresh = get('rollout:hold:stable'); fresh.resumed_at = Math.floor(Date.now() / 1000) - 10; put('rollout:hold:stable', fresh);
minutePasses();
for (const n of [11, 12]) await beat(sites[n], SES(n + 1), '0.1.129', { version: VER, group: 20 + n, state: 'failed', at: NOW, from: '0.1.129' });
check('two new failures → paused again by the automatic stop', get('rollout:hold:stable').held === true && get('rollout:hold:stable').by === 'auto');

console.log('\nthe release POST from publish-release.sh');
const post = async (body: string, sig: string | null, ip = '9.9.9.9') => { const r = await releasePost(new Request(SITE + '/api/cloud/release', { method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip, ...(sig ? { 'x-pg-release-signature': sig } : {}) }, body })); return { status: r.status }; };
const good = JSON.stringify({ channel: 'stable', version: '0.1.131', published: NOW });
const goodSig = toB64(await sign(good));
check('no signature → 401', (await post(good, null)).status === 401);
check('a signature over other bytes → 401', (await post(good.replace('131', '132'), goodSig)).status === 401);
check('garbage signature → 401', (await post(good, '!!!!')).status === 401 && (await post(good, 'AAAA')).status === 401);
check('a valid signed note → 200, remembered as the release', (await post(good, goodSig)).status === 200 && (await R.knownRelease())?.version === '0.1.131');
const oldNote = JSON.stringify({ channel: 'stable', version: '0.1.50', published: NOW - 5 * 86_400 });
check('a validly signed but old note (replay) → 400', (await post(oldNote, toB64(await sign(oldNote)))).status === 400);
const badChan = JSON.stringify({ channel: 'nightly', version: '0.1.131', published: NOW });
check('an unknown channel → 400', (await post(badChan, toB64(await sign(badChan)))).status === 400);
process.env.PG_RELEASE_PUBKEY = '';
check('no release key on the cloud → every note is 401', (await post(good, goodSig, '8.8.8.8')).status === 401);
process.env.PG_RELEASE_PUBKEY = keep;

console.log('\nthe admin view');
const view = await R.rolloutView();
check('view: the release and version; the pause (2 h) pushed phase 1 into the future, so none is open; failures after the resume listed with site names', view.version === VER && view.phase?.index === 0 && view.phase.of === 3 && view.tally.bad.length === 3 && view.tally.bad.every((b) => b.site.startsWith('Site')));
check('openPhase without a delay: phase 1 (5 %) is open', R.openPhase(view.release!, 0, NOW).index === 1 && R.openPhase(view.release!, 0, NOW).pct === 5);
check('view: a hold shifts when everyone gets it', view.everyoneAt === (view.release!.phases[2].at + (view.hold?.delay_s ?? 0)));
const open = R.openPhase(view.release!, 0, NOW + 4 * 86_400);
check('openPhase: day 4 → phase 2 (25 %); with a 2 day shift → still phase 1', open.index === 2 && open.pct === 25 && R.openPhase(view.release!, 2 * 86_400, NOW + 4 * 86_400).index === 1);

console.log('\nreview fixes');
check('a failure without a seen install still counts as tried (F never exceeds A)', R.tally([R.foldBeat(null, 'X', ro('failed'), false, 5)], 6).tried === 1);
// a hold of an OLD release must not hide phase 0 of the new one, nor block pause/resume of it
await publish(staged({ version: '0.1.140' })); minutePasses();
const oldHold = get('rollout:hold:stable'); check('(setup) the hold is for the old release', oldHold.version === VER);
hb = await beat(FOUNDER, SES(90), '0.1.129', null);
check('new release 0.1.140: phase 0 early, not the stale hold of 0.1.130', cmdOf(hb)?.rollout?.version === '0.1.140' && cmdOf(hb).rollout.early === true && cmdOf(hb).rollout.held === undefined);
hb = await beat(sites[20], SES(21), '0.1.129', null);
check('…an ordinary customer gets no stale hold either', !hb.command);
await grant(adm);
r = await act(adm, { action: 'pause', version: '0.1.140' });
check('Roy can pause the new release although the old one is still held', r.status === 200 && get('rollout:hold:stable').version === '0.1.140' && get('rollout:hold:stable').held === true);
// the hold file missed: the next evaluation tries the update server again
holdPuts = []; holdStatus = 500; const hh = get('rollout:hold:stable'); hh.file = false; put('rollout:hold:stable', hh); holdStatus = 200;
await R.evaluate('0.1.140');
check('a hold the update server did not get is pushed again', holdPuts.length === 1 && get('rollout:hold:stable').file === true);
// a failed manifest read is asked again after about a minute, not after five
await publish(staged({ version: '0.1.140' }), true);
check('tampered → no release', (await R.currentRelease(Date.now())) === null);
await publish(staged({ version: '0.1.140' }), false);
R.forgetRelease(); await R.currentRelease(Date.now() - 6 * 60_000); // pretend an old failed ask… then a good manifest
check('after the manifest is good again a call a minute later reads it', (await R.currentRelease(Date.now() + 61_000))?.version === '0.1.140');

done();
