// UPD-SCHED S3 (site side): the window and the planned update in the CLOUD-UPD contract (v3). The heartbeat's
// software.window.days / software.schedule are read field by field; the owner (only) sets the window for one site or the
// same window for all sites, and reschedules or cancels the planned update inside the bounds the controller reported;
// the heartbeat reply carries desired.update_window_* / request.reschedule_at / request.skip_version, signed, and never
// to a controller that does not plan (it would read the request as an install).
// Run: npx tsx tests/upd-sched.test.mts      (KV_BACKEND=d1: the same against D1)
import { readFileSync } from 'node:fs';
import { kv, get, put, seed, lic, check, done, PUBKEY } from './harness.mts';
import { createSession } from '../app/lib/session.ts';

const { parseSoftware, buildCommand, signCommand, requestDone, UPD_PREFIX } = await import('../app/lib/updates.ts');
const { rowFor, settingsOf, planView, windowText, daysOf, daysString, siteTime, siteInput, fromSiteInput, plansUpdates } = await import('../app/lib/updates-view.ts');
const { parseSchedule } = await import('../app/lib/updates-api.ts');
const { POST: heartbeat } = await import('../app/api/cloud/heartbeat/route.ts');
const { POST: schedulePost } = await import('../app/api/_routes/account-updates-schedule.ts');
const { POST: installPost } = await import('../app/api/_routes/account-updates-install.ts');
const { inviteShare, acceptShare } = await import('../app/lib/shares.ts');
const { listAudit } = await import('../app/lib/audit.ts');

const SITE = 'https://powerguardian.cloud';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/cloudupd_contract.json', import.meta.url), 'utf8'));

const unb = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
async function verifyCmd(token: string, pub = PUBKEY): Promise<any | null> {
  if (typeof token !== 'string' || !token.startsWith(UPD_PREFIX)) return null;
  const i = token.lastIndexOf('.');
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(pub), (c) => c.charCodeAt(0)), { name: 'Ed25519' }, false, ['verify']);
  if (!(await crypto.subtle.verify({ name: 'Ed25519' }, key, unb(token.slice(i + 1)), new TextEncoder().encode(token.slice(0, i))))) return null;
  return JSON.parse(new TextDecoder().decode(unb(token.slice(UPD_PREFIX.length, i))));
}

const NOW = Math.floor(Date.now() / 1000);
const PLAN = { version: '0.1.130', at: NOW + 86_400, by: '', moved_reason: '', os: false, security: false, held: false, phase_from: 0, min: NOW + 3600, max: NOW + 30 * 86_400 };
const sw = (o: Record<string, unknown> = {}, plan: Record<string, unknown> | null = {}) => ({
  v: 1, controller: { version: '0.1.129', latest: '0.1.130', available: true }, os: { version: '0.1.107', latest: '', available: false },
  channel: 'stable', channels: ['stable', 'beta'], auto_update: true, window: { enabled: true, start: '02:00', end: '04:00', tz: 'Europe/Amsterdam', days: 'tue,wed' },
  cloud_allowed: true, checked_at: NOW, blocked: '', applied_seq: 0, ...(plan ? { schedule: { ...PLAN, ...plan } } : {}), ...o,
});

console.log('contract v3: the fixture both sides test against');
check('fixture is contract v3', fixture.contract === 3 && /contract v3/.test(fixture._about));
const fsw = parseSoftware(fixture.software)!;
check('software.window.days and software.schedule parse as sent', fsw.window?.days === 'tue,wed' && JSON.stringify(fsw.schedule) === JSON.stringify(fixture.software.schedule), JSON.stringify(fsw.schedule));
const saved = process.env.LEASE_PRIVATE_KEY;
const fc = fixture.command;
for (const name of ['command_window', 'command_reschedule', 'command_skip'] as const) {
  const fx = fixture[name];
  check(`${name} verifies the way the controller checks it`, JSON.stringify(await verifyCmd(fx.token, fc.test_public_key_b64)) === JSON.stringify(fx.payload));
  process.env.LEASE_PRIVATE_KEY = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(fc.test_key_seed_hex, 'hex')]).toString('base64');
  const mine = await signCommand(fx.payload);
  const req = fx.payload.request;
  const built = buildCommand({
    seq: fx.payload.seq, desired: fx.payload.desired,
    request: req ? { id: req.id, component: req.component, version: req.version, kind: req.reschedule_at ? 'reschedule' : req.skip_version ? 'skip' : undefined, reschedule_at: req.reschedule_at, plan_at: req.plan_at } : undefined,
  }, fx.payload.controller_id, fx.payload.site_id, fc.now);
  process.env.LEASE_PRIVATE_KEY = saved;
  check('…the site signs it to the identical token', mine === fx.token);
  check('…and buildCommand makes exactly its JSON (key order included)', JSON.stringify(built) === fx.payload_json, JSON.stringify(built));
}

console.log('\nparseSoftware: window.days and schedule, field by field');
const p = parseSoftware(sw())!;
check('a plan is kept', p.schedule?.version === '0.1.130' && p.schedule.at === PLAN.at && p.schedule.max === PLAN.max && plansUpdates(p));
check('a zone name that looks right but does not exist → "" (never breaks the page)', ['Mars/Phobos', 'Europe/Atlantis'].every((tz) => parseSoftware(sw({ window: { enabled: true, start: '02:00', end: '04:00', tz, days: '' } }))!.window!.tz === ''));
check('days: "" = every day is kept', parseSoftware(sw({ window: { enabled: true, start: '02:00', end: '04:00', tz: 'UTC', days: '' } }))!.window!.days === '');
for (const bad of ['tue,funday', 'tue,tue', 'Tue', ' tue', 'tue;wed', 5, null]) {
  const x = parseSoftware(sw({ window: { enabled: true, start: '02:00', end: '04:00', tz: 'UTC', days: bad } }))!;
  check(`days ${JSON.stringify(bad)} → null (does not plan: no schedule either)`, x.window!.days === null && x.schedule === null && !plansUpdates(x));
}
check('an older controller (no days): no plan read, never planned from here', (() => { const x = parseSoftware(sw({ window: { enabled: true, start: '02:00', end: '04:00', tz: 'UTC' } }))!; return x.window!.days === null && x.schedule === null; })());
const evil = parseSoftware(sw({}, { version: '<b>', at: 1 }))!;
check('a plan with a bad version → null', evil.schedule === null);
const e2 = parseSoftware(sw({}, { by: 'roy', moved_reason: 'x'.repeat(300) + '<img>', os: 'yes', security: 1, extra: 1 }))!.schedule!;
check('by only cloud/local, reason capped without markup, booleans only when true, no extra keys',
  e2.by === '' && e2.moved_reason.length === 160 && !/[<>]/.test(e2.moved_reason) && !e2.os && !e2.security && !('extra' in e2));
check('job kind: install by default, reschedule/skip kept, anything else drops the job',
  parseSoftware(sw({ job: { id: 'a'.repeat(32), component: 'controller', state: 'done', version: '0.1.130', message: '', at: 1 } }))!.job?.kind === 'install'
  && parseSoftware(sw({ job: { id: 'a'.repeat(32), component: 'controller', state: 'done', version: '0.1.130', message: '', at: 1, kind: 'skip' } }))!.job?.kind === 'skip'
  && parseSoftware(sw({ job: { id: 'a'.repeat(32), component: 'controller', state: 'done', version: '0.1.130', message: '', at: 1, kind: 'install-now' } }))!.job === null);

console.log('\ntime in the site\'s time zone');
const t0 = Date.UTC(2026, 11, 15, 1, 0) / 1000; // 02:00 in Amsterdam (CET)
check('siteTime: "Tue 15 Dec 02:00" in Europe/Amsterdam', siteTime(t0, 'Europe/Amsterdam') === 'Tue 15 Dec 02:00', siteTime(t0, 'Europe/Amsterdam'));
check('siteTime without a zone says UTC', siteTime(t0, '') === 'Tue 15 Dec 01:00 UTC');
check('siteInput / fromSiteInput round trip (winter)', siteInput(t0, 'Europe/Amsterdam') === '2026-12-15T02:00' && fromSiteInput('2026-12-15T02:00', 'Europe/Amsterdam') === t0);
check('…summer time too', fromSiteInput('2026-07-01T02:00', 'Europe/Amsterdam') === Date.UTC(2026, 6, 1, 0, 0) / 1000);
check('…a time the clock skips (DST) or not a time → null', fromSiteInput('2026-03-29T02:30', 'Europe/Amsterdam') === null && fromSiteInput('2026-02-31T02:00', 'UTC') === null && fromSiteInput('tomorrow', 'UTC') === null);
check('days: canonical Monday first, all seven = ""', daysString(['wed', 'tue']) === 'tue,wed' && daysString(daysOf('')!) === '' && daysOf('tue,tue') === null);
check('window text of a stored status from before UPD-SCHED (no days key) is empty, never a crash', windowText({ ...p, window: { enabled: true, start: '02:00', end: '05:00', tz: 'UTC' } } as any) === '');
check('window text', windowText(p) === 'Tue, Wed · 02:00–04:00' && windowText(parseSoftware(sw({ window: { enabled: true, start: '02:00', end: '05:00', tz: 'UTC', days: '' } }))) === 'Every day · 02:00–05:00');

console.log('\nwhat the row shows (planView)');
const site = (o: any = {}) => ({ id: 's1', name: 'HP', model: null, role: 'owner', online: true, last_seen: Date.now(), software: parseSoftware(sw()), pending: null, ...o });
let v = planView(site() as any)!;
check('planned: "0.1.130 · Planned: <site time>", owner may move and skip', v.text === `0.1.130 · Planned: ${siteTime(PLAN.at, 'Europe/Amsterdam')}` && v.canMove && v.canSkip);
v = planView(site({ software: parseSoftware(sw({}, { held: true })) }) as any)!;
check('held → "Paused by PowerGuardian", nothing to move or skip', v.text === '0.1.130 · Paused by PowerGuardian' && v.tone === 'held' && !v.canMove && !v.canSkip);
v = planView(site({ software: parseSoftware(sw({}, { moved_reason: 'power outage during the window', by: 'cloud' })) }) as any)!;
check('why it moved, and that it was moved from PG Cloud', v.note.includes('Moved: power outage during the window.') && v.note.includes('Rescheduled from PG Cloud.') && v.tone === 'moved');
v = planView(site({ software: parseSoftware(sw({}, { security: true })) }) as any)!;
check('a security fix: can move, never skip', v.canMove && !v.canSkip && v.note.includes('not skipped'));
v = planView(site({ software: parseSoftware(sw({}, { os: true })) }) as any)!;
check('PG OS: a reminder, never installs by itself', v.text.startsWith('PG OS 0.1.130 · Reminder:') && v.note.includes('never installs by itself'));
check('admin and viewer: see it, change nothing', ['admin', 'viewer'].every((role) => { const x = planView(site({ role }) as any)!; return !!x && !x.canMove && !x.canSkip; }));
check('offline / cloud off / older controller → no plan line', !planView(site({ online: false }) as any) && !planView(site({ software: parseSoftware(sw({ cloud_allowed: false })) }) as any)
  && !planView(site({ software: parseSoftware(sw({ window: { enabled: true, start: '02:00', end: '04:00', tz: 'UTC' } })) }) as any));
check('a job stored before UPD-SCHED (no kind) still shows as the install it is', rowFor(site({ software: { ...p, job: { id: 'd'.repeat(32), component: 'controller', state: 'downloading', version: '0.1.130', message: '', at: NOW } } }) as any, 'controller').state === 'Updating…');
check('a Reschedule on its way is not an install request in the row', rowFor(site({ pending: { request: { id: 'b'.repeat(32), component: 'controller', version: '0.1.130', at: Date.now(), kind: 'reschedule', reschedule_at: NOW + 3600 } } }) as any, 'controller').kind === 'available');
check('…and the plan line says it is on its way', planView(site({ pending: { request: { id: 'b'.repeat(32), component: 'controller', version: '0.1.130', at: Date.now(), kind: 'skip' } } }) as any)!.sending === 'Skipping…');
check('a refused Reschedule shows the controller\'s reason on the plan, not as a failed install',
  (() => { const s = site({ software: parseSoftware(sw({ job: { id: 'c'.repeat(32), component: 'controller', state: 'refused', version: '0.1.130', message: 'The latest time for an update is Thu 14 Jan 02:00.', at: NOW, kind: 'reschedule' } })) }) as any;
    return planView(s)!.refused.startsWith('Not changed: The latest time') && !rowFor(s, 'controller').failed; })());
check('a window on its way shows as sending', settingsOf(site({ pending: { desired: { update_window_days: 'sat', update_window_start: '01:00', update_window_end: '03:00' } } }) as any).sending);
check('requestDone: a Reschedule is done when its plan is gone or changed', requestDone({ id: 'x', component: 'controller', version: '0.1.130', kind: 'reschedule' }, parseSoftware(sw({}, null))!)
  && requestDone({ id: 'x', component: 'controller', version: '0.1.129', kind: 'skip' }, p) && !requestDone({ id: 'x', component: 'controller', version: '0.1.130', kind: 'skip' }, p));

console.log('\nparseSchedule: the body, before any role or step-up');
const bad = [
  {}, { action: 'install', site_id: 'a', version: '0.1.130' },
  { action: 'window', site_ids: [], days: 'tue', start: '02:00', end: '04:00' },
  { action: 'window', site_ids: ['a'], days: 'tue,funday', start: '02:00', end: '04:00' },
  { action: 'window', site_ids: ['a'], days: 'tue,tue', start: '02:00', end: '04:00' },
  { action: 'window', site_ids: ['a'], days: 'tue', start: '2:00', end: '04:00' },
  { action: 'window', site_ids: ['a'], days: 'tue', start: '02:00', end: '02:00' },
  { action: 'window', site_ids: ['a'], days: 'tue', start: '24:00', end: '04:00' },
  { action: 'window', site_ids: Array.from({ length: 21 }, (_, i) => 's' + i), days: 'tue', start: '02:00', end: '04:00' },
  { action: 'reschedule', site_id: 'a', version: '0.1.130', at: 'tomorrow' },
  { action: 'reschedule', site_id: 'a', version: '0.1.130', at: 1.5 },
  { action: 'reschedule', site_id: 'a', version: '0.1.130', at: -1 },
  { action: 'reschedule', site_id: 'a', version: '<b>', at: NOW },
  { action: 'skip', site_id: 'a' },
];
check('every malformed body → 400', bad.every((b) => { const r = parseSchedule(b); return !r.ok && r.status === 400; }));
const okW = parseSchedule({ action: 'window', site_ids: ['a', 'a', 'b'], days: '', start: '01:00', end: '03:30' });
check('a window: "" = every day, sites de-duplicated', okW.ok && okW.action === 'window' && okW.days === '' && okW.site_ids.length === 2);

// ---- setup: anna owns HP (plans) and Acer (plans) and Old (an older controller); adam is admin and vera viewer of HP
const CID = 'c'.repeat(64), CID2 = 'd'.repeat(64), CID3 = '9'.repeat(64);
const HP = lic('us-hp', 'anna@a.test', { site_name: 'HP', claimed_by: CID });
const ACER = lic('us-acer', 'anna@a.test', { site_name: 'Acer', claimed_by: CID2 });
const OLD = lic('us-old', 'anna@a.test', { site_name: 'Old', claimed_by: CID3 });
const BOB = lic('us-bob', 'bob@b.test', { site_name: 'Bob', claimed_by: 'e'.repeat(64) });
seed(HP, ACER, OLD, BOB);
for (const [who, role] of [['vera@v.test', 'viewer'], ['adam@ad.test', 'admin']] as const) {
  const inv = await inviteShare('anna@a.test', HP.id, who, role);
  if (inv.ok) await acceptShare(who, HP.id, inv.value.token);
}
const anna = await createSession('anna@a.test'), bob = await createSession('bob@b.test'), vera = await createSession('vera@v.test'), adam = await createSession('adam@ad.test');
const grantKey = async (sid: string) => 'stepup:' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('pg step-up|' + sid)))].map((x) => x.toString(16).padStart(2, '0')).join('');
const grant = async (sid: string) => put(await grantKey(sid), '1');
const beat = async (lc: any, cid: string, body: Record<string, unknown> = {}) => {
  const s = get('sitestatus:' + lc.id); if (s) { s.received_at -= 60_000; put('sitestatus:' + lc.id, s); }
  const r = await heartbeat(new Request(SITE + '/api/cloud/heartbeat', { method: 'POST', headers: { authorization: 'Bearer ' + lc.token, 'content-type': 'application/json' },
    body: JSON.stringify({ controller_id: cid, site_name: 'whatever', devices: [], ...body }) }));
  return { status: r.status, ...(await r.json()) } as any;
};
const post = (fn: any, path: string, cookie: string | null, body: unknown, o: { origin?: string } = {}) => fn(new Request(SITE + path, {
  method: 'POST', headers: { 'content-type': 'application/json', origin: o.origin ?? SITE, ...(cookie ? { cookie: 'pg_session=' + cookie } : {}) }, body: JSON.stringify(body),
})).then(async (r: Response) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }) as any);
const sched = (cookie: string | null, body: unknown, o = {}) => post(schedulePost, '/api/account/updates/schedule', cookie, body, o);
const oldSw = sw({ window: { enabled: true, start: '02:00', end: '05:00', tz: 'Europe/Amsterdam' } }, null);
await beat(HP, CID, { software: sw() });
await beat(ACER, CID2, { software: sw() });
await beat(OLD, CID3, { software: oldSw });
await beat(BOB, 'e'.repeat(64), { software: sw() });

console.log('\nPOST /api/account/updates/schedule: who');
const MOVE = { action: 'reschedule', site_id: HP.id, version: '0.1.130', at: NOW + 2 * 86_400 };
check('no session → 401', (await sched(null, MOVE)).status === 401);
check('another origin (CSRF) → 403, nothing asked', (await sched(anna, MOVE, { origin: 'https://evil.example' })).status === 403 && !kv.has('updreq:' + HP.id));
await grant(bob);
check('stranger → 404, nothing asked', (await sched(bob, MOVE)).status === 404 && !kv.has('updreq:' + HP.id));
await grant(adam); await grant(vera);
let r = await sched(adam, MOVE);
check('admin of a shared site → 403 (owner only), nothing asked', r.status === 403 && r.error === 'forbidden' && !kv.has('updreq:' + HP.id));
check('viewer → 403', (await sched(vera, MOVE)).status === 403);
r = await sched(adam, { action: 'window', site_ids: [HP.id], days: 'sat', start: '02:00', end: '04:00' });
check('admin cannot set the window either', r.status === 403 && !kv.has('upddes:' + HP.id));
r = await sched(anna, MOVE);
check('owner without a step-up → 403 step_up, nothing asked', r.status === 403 && r.error === 'step_up' && !kv.has('updreq:' + HP.id));

console.log('\nReschedule / Cancel: inside the controller\'s bounds');
await grant(anna);
for (const [name, body, reason] of [
  ['after the latest time', { ...MOVE, at: PLAN.max + 60 }, 'too_late'],
  ['before the earliest (own phase)', { ...MOVE, at: PLAN.min - 30 }, 'too_early'],
  ['in the past', { ...MOVE, at: NOW - 3600 }, 'bad_time'],
  ['under 2 minutes from now (it could pass before the controller gets it)', { ...MOVE, at: NOW + 90 }, 'bad_time'],
  ['another version than planned', { ...MOVE, version: '0.1.131' }, 'changed'],
] as const) {
  r = await sched(anna, body);
  check(`${name} → refused (${reason}), nothing asked`, r.error === reason && !kv.has('updreq:' + HP.id), JSON.stringify(r));
}
r = await sched(anna, MOVE);
const rec = get('updreq:' + HP.id);
check('a time inside the bounds → stored as a reschedule of the plan, with the plan\'s time as seen', r.status === 200 && rec.kind === 'reschedule' && rec.reschedule_at === MOVE.at && rec.plan_at === PLAN.at && rec.version === '0.1.130' && rec.component === 'controller' && rec.claimed_by === CID);
check('the page gets it as pending (no who)', r.pending.request.kind === 'reschedule' && r.pending.request.reschedule_at === MOVE.at && !('by' in r.pending.request));
check('the step-up is not used up (a delay, like the channel)', kv.has(await grantKey(anna)));
check('audited: update.schedule', (await listAudit(50)).some((a: any) => a.action === 'update.schedule' && a.actor === 'anna@a.test' && a.license_id === HP.id));
check('a second change while one is on its way → busy', (await sched(anna, { action: 'skip', site_id: HP.id, version: '0.1.130' })).error === 'busy');
check('an install while a Reschedule is on its way → not started (busy)', (await post(installPost, '/api/account/updates/install', anna, { items: [{ site_id: HP.id, component: 'controller' }] })).results?.[0]?.reason === 'busy');
await grant(anna);

let hb = await beat(HP, CID, { software: sw() });
let cmd = await verifyCmd(hb.command);
check('the heartbeat reply: request with reschedule_at, signed and bound', !!cmd && cmd.controller_id === CID && cmd.site_id === HP.id && cmd.request.id === rec.id
  && cmd.request.reschedule_at === MOVE.at && cmd.request.plan_at === PLAN.at && cmd.request.version === '0.1.130' && !('skip_version' in cmd.request) && !('by' in cmd.request));
hb = await beat(HP, CID, { software: sw({ job: { id: rec.id, component: 'controller', state: 'done', version: '0.1.130', message: '', at: NOW, kind: 'reschedule' } }, { at: MOVE.at, by: 'cloud' }) });
check('done once the controller reports the job: dropped, no command', !kv.has('updreq:' + HP.id) && !('command' in hb));

r = await sched(anna, { action: 'skip', site_id: HP.id, version: '0.1.130' });
const skip = get('updreq:' + HP.id);
check('Cancel → a skip of the planned version', r.status === 200 && skip.kind === 'skip' && skip.version === '0.1.130');
cmd = await verifyCmd((await beat(HP, CID, { software: sw({}, { at: MOVE.at, by: 'cloud' }) })).command);
check('…signed as request.skip_version = version, with plan_at', cmd?.request.plan_at === MOVE.at && cmd?.request.skip_version === '0.1.130' && cmd.request.version === '0.1.130' && !('reschedule_at' in cmd.request));
await beat(HP, CID, { software: sw({}, null) });
check('…dropped once nothing is planned any more', !kv.has('updreq:' + HP.id));

await beat(HP, CID, { software: sw({}, { security: true }) });
r = await sched(anna, { action: 'skip', site_id: HP.id, version: '0.1.130' });
check('a security fix cannot be skipped → 409, nothing asked', r.status === 409 && r.error === 'security' && !kv.has('updreq:' + HP.id));
await beat(HP, CID, { software: sw({}, { held: true }) });
check('a held release cannot be moved from here', (await sched(anna, MOVE)).error === 'held');
await beat(HP, CID, { software: sw({}, null) });
check('nothing planned → 409', (await sched(anna, MOVE)).error === 'nothing_planned');
check('an older controller → 409 old_controller, never a request it would read as an install', (await sched(anna, { ...MOVE, site_id: OLD.id })).error === 'old_controller' && !kv.has('updreq:' + OLD.id));
// even a request that got stored somehow is never sent to a controller that does not plan
put('updreq:' + OLD.id, { id: 'f'.repeat(32), component: 'controller', version: '0.1.130', by: 'x', at: Date.now(), claimed_by: CID3, kind: 'skip', plan_at: PLAN.at });
hb = await beat(OLD, CID3, { software: oldSw });
check('…a stored Reschedule/Cancel for an older controller is dropped, not sent', !('command' in hb) && !kv.has('updreq:' + OLD.id));

console.log('\na Reschedule whose time comes before the controller gets it');
await beat(HP, CID, { software: sw() });
const lateId = 'a1'.repeat(16);
put('updreq:' + HP.id, { id: lateId, component: 'controller', version: '0.1.130', by: 'anna@a.test', at: Date.now() - 60_000, claimed_by: CID, kind: 'reschedule', reschedule_at: NOW + 30, plan_at: PLAN.at });
hb = await beat(HP, CID, { software: sw() });
check('not sent (the controller would only refuse it): no command', !('command' in hb));
const lateSite = (await (await import('../app/lib/updates-api.ts')).listUpdates('anna@a.test')).find((x: any) => x.id === HP.id)!;
check('the page gets it as late, and the plan line says it was not changed', lateSite.pending?.request?.late === true && /^Not changed: that time passed/.test(planView(lateSite)!.refused) && !planView(lateSite)!.sending);
r = await sched(anna, { ...MOVE, at: NOW + 3 * 86_400 });
check('a late one does not block a new Reschedule', r.status === 200 && get('updreq:' + HP.id).id !== lateId);
kv.delete('updreq:' + HP.id);
put('updreq:' + HP.id, { id: lateId, component: 'controller', version: '0.1.130', by: 'anna@a.test', at: Date.now() - 60_000, claimed_by: CID, kind: 'reschedule', reschedule_at: NOW + 30, plan_at: PLAN.at });
await grant(anna);
r = await post(installPost, '/api/account/updates/install', anna, { items: [{ site_id: HP.id, component: 'controller' }] });
const inst = get('updreq:' + HP.id);
check('a late one is replaced by Install now: a kind-less install of the latest version', r.status === 200 && r.results[0].ok && inst.id !== lateId && inst.kind === undefined
  && inst.reschedule_at === undefined && inst.plan_at === undefined && inst.version === '0.1.130' && inst.component === 'controller', JSON.stringify({ r, inst }));
kv.delete('updreq:' + HP.id);
await grant(anna);

console.log('\nfail closed: a damaged schedule record never becomes an install');
for (const [name, extra] of [
  ['reschedule without reschedule_at', { kind: 'reschedule', plan_at: PLAN.at }],
  ['reschedule without plan_at', { kind: 'reschedule', reschedule_at: NOW + 86_400 }],
  ['reschedule_at not a number', { kind: 'reschedule', reschedule_at: '1', plan_at: PLAN.at }],
  ['skip without plan_at', { kind: 'skip' }],
  ['an unknown kind', { kind: 'install-now', plan_at: PLAN.at }],
] as const) {
  put('updreq:' + HP.id, { id: 'b2'.repeat(16), component: 'controller', version: '0.1.130', by: 'x', at: Date.now(), claimed_by: CID, ...extra });
  hb = await beat(HP, CID, { software: sw() });
  check(`${name} → no command at all (never a signed install)`, !('command' in hb), JSON.stringify(hb.command ? await verifyCmd(hb.command) : null));
}
check('buildCommand: a request whose kind is incomplete is left out', buildCommand({ seq: 1, request: { id: 'c'.repeat(32), component: 'controller', version: '0.1.130', kind: 'reschedule' } as any }, CID, HP.id) === null
  && buildCommand({ seq: 1, request: { id: 'c'.repeat(32), component: 'controller', version: '0.1.130', kind: 'nope' } as any }, CID, HP.id) === null);
kv.delete('updreq:' + HP.id);

console.log('\nthe window: one site, and the same window for all sites');
r = await sched(anna, { action: 'window', site_ids: [HP.id], days: 'mon,fri', start: '01:00', end: '03:00' });
check('one site → desired window stored', r.status === 200 && r.results[0].ok && JSON.stringify(get('upddes:' + HP.id).desired) === JSON.stringify({ update_window_days: 'mon,fri', update_window_start: '01:00', update_window_end: '03:00' }));
r = await sched(anna, { action: 'window', site_ids: [HP.id, ACER.id, OLD.id], days: 'tue,wed', start: '02:00', end: '04:00' });
check('same window for all sites: per site, the older controller says why', r.status === 200 && r.results.length === 3
  && r.results.filter((x: any) => x.ok).length === 2 && r.results.find((x: any) => x.site_id === OLD.id).reason === 'old_controller' && !kv.has('upddes:' + OLD.id));
check('…a stranger\'s site anywhere in the list → 404 for all of it', (await sched(anna, { action: 'window', site_ids: [ACER.id, BOB.id], days: 'sat', start: '02:00', end: '04:00' })).status === 404
  && get('upddes:' + ACER.id).desired.update_window_days === 'tue,wed');
cmd = await verifyCmd((await beat(ACER, CID2, { software: sw() })).command);
check('the heartbeat reply: desired.update_window_* with a seq above applied_seq', cmd?.desired.update_window_days === 'tue,wed' && cmd.desired.update_window_start === '02:00' && cmd.desired.update_window_end === '04:00' && cmd.seq >= 1);
await beat(ACER, CID2, { software: sw({ applied_seq: cmd.seq }) });
check('…dropped once applied', !kv.has('upddes:' + ACER.id));
check('audited: update.window', (await listAudit(50)).some((a: any) => a.action === 'update.window' && a.license_id === ACER.id && /Tue, Wed · 02:00–04:00/.test(a.detail)));

done();
