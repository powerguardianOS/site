// CLOUD-UPD V1 (site side): the heartbeat's `software` report is rebuilt field by field, owners/admins ask for updates
// from the Updates tab (viewer 403, stranger 404, step-up required and used up), and the heartbeat reply carries a
// command signed with the lease key ("pgupd1." domain) and bound to the holder's controller id and the site — until the
// controller reports it done. Run: npx tsx tests/updates.test.mts      (KV_BACKEND=d1: the same against D1)
import { readFileSync, existsSync } from 'node:fs';
import { kv, kvExp, get, put, seed, lic, check, done, PUBKEY } from './harness.mts';
import { createSession } from '../app/lib/session.ts';

const { parseSoftware, requestDone, requestExpired, cmpVersion, UPD_PREFIX, UPD_TTL_S, UPD_CMD_LIFE_S } = await import('../app/lib/updates.ts');
const { rowFor, counts, updatable, settingsOf } = await import('../app/lib/updates-view.ts');
const { POST: heartbeat } = await import('../app/api/cloud/heartbeat/route.ts');
const { GET: listGet } = await import('../app/api/_routes/account-updates.ts');
const { POST: settingsPost } = await import('../app/api/_routes/account-updates-settings.ts');
const { POST: installPost } = await import('../app/api/_routes/account-updates-install.ts');
const { inviteShare, acceptShare } = await import('../app/lib/shares.ts');
const { listAudit } = await import('../app/lib/audit.ts');

const SITE = 'https://powerguardian.cloud';
const FIXTURE = new URL('./fixtures/cloudupd_contract.json', import.meta.url);
const fixture = existsSync(FIXTURE) ? JSON.parse(readFileSync(FIXTURE, 'utf8')) : null;

// ---- the controller's view of a command: exactly what controller/sso.go leaseSignedBody does, own prefix
const unb = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
async function verifyCmd(token: string, pub = PUBKEY): Promise<any | null> {
  if (!token.startsWith(UPD_PREFIX)) return null;
  const i = token.lastIndexOf('.');
  if (i <= UPD_PREFIX.length) return null;
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(pub), (c) => c.charCodeAt(0)), { name: 'Ed25519' }, false, ['verify']);
  if (!(await crypto.subtle.verify({ name: 'Ed25519' }, key, unb(token.slice(i + 1)), new TextEncoder().encode(token.slice(0, i))))) return null;
  return JSON.parse(new TextDecoder().decode(unb(token.slice(UPD_PREFIX.length, i))));
}

const sw = (o: Record<string, unknown> = {}) => ({
  v: 1, controller: { version: '0.1.122', latest: '0.1.123', available: true }, os: { version: '0.1.107', latest: '', available: false },
  channel: 'beta', channels: ['stable', 'beta'], auto_update: true, window: { enabled: true, start: '02:00', end: '05:00', tz: 'Europe/Amsterdam' },
  cloud_allowed: true, checked_at: 1763700000, blocked: '', applied_seq: 0, ...o,
});

console.log('parseSoftware: field by field');
const p = parseSoftware(sw())!;
check('a well-formed report is kept', p.controller.version === '0.1.122' && p.controller.latest === '0.1.123' && p.controller.available && p.channel === 'beta' && p.auto_update && p.cloud_allowed);
check('window kept', p.window?.start === '02:00' && p.window.end === '05:00' && p.window.tz === 'Europe/Amsterdam');
check('no job → job null', p.job === null);
check('absent / not an object / unknown version → null (older controller)', parseSoftware(undefined) === null && parseSoftware('x') === null && parseSoftware([sw()]) === null && parseSoftware(sw({ v: 2 })) === null);
const evil = parseSoftware(sw({
  controller: { version: '<script>', latest: '0.1.123; rm -rf /', available: true }, os: { version: '1.2', latest: '9.9.9', available: 'yes' },
  channel: 'nightly', channels: ['stable', 'evil', 'test', 'test'], auto_update: 'true', cloud_allowed: 1,
  window: { enabled: true, start: '25:00', end: '5:00', tz: 'Europe/<b>' }, blocked: 'x'.repeat(500) + '<img>', checked_at: -5, applied_seq: 1.5,
  extra: 'dropped', job: { id: 'A'.repeat(32), component: 'controller', state: 'done', version: 'v1', message: 'm'.repeat(400), at: 1 },
}))!;
check('versions that are not x.y.z → ""', evil.controller.version === '' && evil.controller.latest === '' && evil.os.version === '');
check('available only with a valid latest and a real true', evil.controller.available === false && evil.os.available === false);
check('channel enum checked; channels filtered + de-duplicated', evil.channel === '' && JSON.stringify(evil.channels) === '["stable","test"]');
check('booleans only when really true', evil.auto_update === false && evil.cloud_allowed === false);
check('window fields checked', evil.window!.start === '' && evil.window!.end === '' && evil.window!.tz === '');
const tzOf = (tz: unknown) => parseSoftware(sw({ window: { enabled: true, start: '02:00', end: '05:00', tz } }))!.window!.tz;
check('tz: IANA names kept', tzOf('Europe/Amsterdam') === 'Europe/Amsterdam' && tzOf('UTC') === 'UTC' && tzOf('America/Argentina/Buenos_Aires') === 'America/Argentina/Buenos_Aires' && tzOf('Etc/GMT+1') === 'Etc/GMT+1');
check('tz: a path, "Local", a leading slash, too deep or not a string → ""', [':/etc/localtime', '/etc/localtime', 'Local', 'Europe/', 'a/b/c/d', '../x', 'Europe/Amster dam', 5, 'A'.repeat(65)].every((t) => tzOf(t) === ''));
check('blocked capped at 160, no markup', evil.blocked.length === 160 && !/[<>]/.test(evil.blocked));
check('bad numbers → 0', evil.checked_at === 0 && evil.applied_seq === 0);
check('unknown keys are not kept', !('extra' in evil) && Object.keys(evil).length === 14);
check('job: id lower-cased, message capped, bad version → ""', evil.job?.id === 'a'.repeat(32) && evil.job.message.length === 200 && evil.job.version === '');
check('job with a bad id / state / component → dropped', [{ id: 'x', component: 'controller', state: 'done' }, { id: 'a'.repeat(32), component: 'connector', state: 'done' }, { id: 'a'.repeat(32), component: 'os', state: 'exploded' }]
  .every((j) => parseSoftware(sw({ job: j }))!.job === null));
check('available=true with latest == version is not an update', parseSoftware(sw({ controller: { version: '0.1.123', latest: '0.1.123', available: true } }))!.controller.available === false);

if (fixture) {
  console.log('\nthe controller builder\'s contract fixture (tests/fixtures/cloudupd_contract.json)');
  const body = fixture.heartbeat_software ?? fixture.software ?? fixture.heartbeat?.software ?? fixture;
  const f = parseSoftware(body);
  check('the fixture\'s software report parses', !!f, JSON.stringify(body).slice(0, 200));
  if (f) for (const k of ['channel', 'auto_update', 'cloud_allowed', 'applied_seq', 'blocked'] as const) {
    if (k in body) check(`…${k} kept as sent`, JSON.stringify(f[k]) === JSON.stringify(body[k]), `${JSON.stringify(f[k])} vs ${JSON.stringify(body[k])}`);
  }
  if (f && body.controller) check('…controller versions kept', f.controller.version === body.controller.version && f.controller.latest === (body.controller.latest ?? ''));
  if (f && body.job) check('…job kept', f.job?.id === String(body.job.id).toLowerCase() && f.job.state === body.job.state && f.job.component === body.job.component);
  if (fixture.command) {
    const fc = fixture.command;
    check('the fixture\'s signed command verifies here the way the controller checks it', JSON.stringify(await verifyCmd(fc.token, fc.test_public_key_b64)) === JSON.stringify(fc.payload));
    // Ed25519 is deterministic: with the fixture's test key, the site signs exactly the fixture's bytes
    const saved = process.env.LEASE_PRIVATE_KEY;
    process.env.LEASE_PRIVATE_KEY = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(fc.test_key_seed_hex, 'hex')]).toString('base64');
    const { signCommand, buildCommand } = await import('../app/lib/updates.ts');
    const mine = await signCommand(fc.payload);
    const built = buildCommand({ seq: fc.payload.seq, desired: fc.payload.desired, request: fc.payload.request }, fc.payload.controller_id, fc.payload.site_id, fc.now);
    // UPD-NUDGE: the full command with check_now, and a command with only check_now (a lagging Test/Beta controller)
    const fw = fixture.command_with_check_now, fn = fixture.command_check_now;
    const mineW = fw ? await signCommand(fw.payload) : null;
    const builtW = fw ? buildCommand({ seq: fw.payload.seq, desired: fw.payload.desired, request: fw.payload.request, check_now: true }, fw.payload.controller_id, fw.payload.site_id, fc.now) : null;
    const mineN = fn ? await signCommand(fn.payload) : null;
    const builtN = fn ? buildCommand({ seq: fn.payload.seq, check_now: true }, fn.payload.controller_id, fn.payload.site_id, fc.now) : null;
    process.env.LEASE_PRIVATE_KEY = saved;
    check('the site signs the fixture payload to the identical token (prefix, JSON, signature)', mine === fc.token, String(mine).slice(0, 60));
    check('buildCommand makes the same JSON (key order, exp = iat + 600 there; ours uses 300)', JSON.stringify({ ...built, exp: fc.payload.exp }) === fc.payload_json);
    check('the plain fixture command has no check_now', !('check_now' in fc.payload) && !('check_now' in (built ?? {})));
    check('the full command with check_now verifies the way the controller checks it', !!fw && JSON.stringify(await verifyCmd(fw.token, fc.test_public_key_b64)) === JSON.stringify(fw.payload));
    check('…the site signs it to the identical token', !!fw && mineW === fw.token, String(mineW).slice(0, 60));
    check('…and buildCommand({…, check_now}) makes exactly its JSON (check_now last)', !!fw && JSON.stringify({ ...builtW, exp: fw.payload.exp }) === fw.payload_json, JSON.stringify(builtW));
    check('the check_now-only fixture verifies the way the controller checks it', !!fn && JSON.stringify(await verifyCmd(fn.token, fc.test_public_key_b64)) === JSON.stringify(fn.payload));
    check('…the site signs it to the identical token', !!fn && mineN === fn.token, String(mineN).slice(0, 60));
    check('…and buildCommand({check_now}) makes exactly its JSON (exp = iat + 300)', !!fn && JSON.stringify(builtN) === fn.payload_json, JSON.stringify(builtN));
    check('buildCommand: check_now false alone is no command', buildCommand({ seq: 1, check_now: false }, fc.payload.controller_id, fc.payload.site_id, fc.now) === null);
    // STAGE-1 N3 (contract v2): a rollout hold + delay on its own, and phase 0 (early) with check_now. The site builds
    // these in N4; today: they verify here as on the controller, and the site's signer makes the identical bytes.
    for (const name of ['command_rollout', 'command_rollout_early'] as const) {
      const fr = fixture[name];
      check(`${name} verifies the way the controller checks it`, !!fr && JSON.stringify(await verifyCmd(fr.token, fc.test_public_key_b64)) === JSON.stringify(fr.payload));
      process.env.LEASE_PRIVATE_KEY = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(fc.test_key_seed_hex, 'hex')]).toString('base64');
      const mineR = fr ? await signCommand(fr.payload) : null;
      process.env.LEASE_PRIVATE_KEY = saved;
      check('…the site signs it to the identical token', !!fr && mineR === fr.token, String(mineR).slice(0, 60));
    }
  }
  if (body.rollout) check('software.rollout (STAGE-1) does not stop the report from parsing', !!f && f.channel === body.channel);
} else {
  console.log('\n(no controller fixture yet: tests/fixtures/cloudupd_contract.json — the contract example above stands in)');
}

console.log('\nrows (what the tab shows)');
const site = (o: any = {}) => ({ id: 's1', name: 'HP', model: null, role: 'owner', online: true, last_seen: Date.now(), software: parseSoftware(sw()), pending: null, ...o });
check('update available → Update button, "0.1.122 → 0.1.123"', rowFor(site(), 'controller').canUpdate && rowFor(site(), 'controller').version === '0.1.122 → 0.1.123');
check('PG OS up to date → "Up to date" (no button)', rowFor(site(), 'os').kind === 'current' && !rowFor(site(), 'os').canUpdate);
check('viewer: never a button', !rowFor(site({ role: 'viewer' }), 'controller').canUpdate);
check('offline → greyed, "Last seen …", no button', rowFor(site({ online: false, last_seen: Date.now() - 2 * 3600_000 }), 'controller').state === 'Last seen 2 h ago' && !rowFor(site({ online: false }), 'controller').canUpdate);
check('no software (older controller) → the 0.1.123 line', rowFor(site({ software: null }), 'controller').state === 'Update this controller to 0.1.123 or later to manage updates here');
check('cloud_allowed=false → turned off line', rowFor(site({ software: parseSoftware(sw({ cloud_allowed: false })) }), 'controller').state === 'Updates from PG Cloud are turned off on this controller');
const reqId = 'b'.repeat(32);
const pend = { request: { id: reqId, component: 'controller', version: '0.1.123', at: Date.now() } };
check('requested, not yet picked up → "Requested · starts within a minute"', rowFor(site({ pending: pend }), 'controller').state === 'Requested · starts within a minute');
check('job running → "Updating…"', rowFor(site({ pending: pend, software: parseSoftware(sw({ job: { id: reqId, component: 'controller', state: 'downloading', version: '0.1.123', message: '', at: 1 } })) }), 'controller').state === 'Updating…');
check('staged/blocked → "Waiting: <reason>"', rowFor(site({ pending: pend, software: parseSoftware(sw({ blocked: 'A UPS is on battery', job: { id: reqId, component: 'controller', state: 'staged_waiting', version: '0.1.123', message: '', at: 1 } })) }), 'controller').state === 'Waiting: A UPS is on battery');
const failedRow = rowFor(site({ software: parseSoftware(sw({ job: { id: reqId, component: 'controller', state: 'failed', version: '0.1.123', message: 'signature check failed', at: Math.floor(Date.now() / 1000) } })) }), 'controller');
check('failed → "Failed: …", and Update stays available', failedRow.state === 'Failed: signature check failed' && failedRow.failed && failedRow.canUpdate);
check('counts + Update all list only rows with a button', counts([site(), site({ id: 's2', online: false })]).available === 1 && updatable([site(), site({ id: 's3', role: 'viewer' })], 'controller').length === 1);
check('pending desired shows as the setting (on its way)', settingsOf(site({ pending: { desired: { channel: 'stable' } } })).channel === 'stable' && settingsOf(site({ pending: { desired: { channel: 'stable' } } })).sending);

// ---- setup: owner anna with HP (holder CID) and Acer, bob a stranger, vera a viewer, adam an admin of HP
const CID = 'c'.repeat(64), CID2 = 'd'.repeat(64);
const HP = lic('upd-hp', 'anna@a.test', { site_name: 'HP', claimed_by: CID, claimed_hostname: 'hp-prodesk' });
const ACER = lic('upd-acer', 'anna@a.test', { site_name: 'Acer', claimed_by: CID2 });
const BOB = lic('upd-bob', 'bob@b.test', { site_name: 'Bob', claimed_by: 'e'.repeat(64) });
seed(HP, ACER, BOB);
for (const [who, role] of [['vera@v.test', 'viewer'], ['adam@ad.test', 'admin']] as const) {
  const inv = await inviteShare('anna@a.test', HP.id, who, role);
  if (inv.ok) await acceptShare(who, HP.id, inv.value.token);
}
const anna = await createSession('anna@a.test'), bob = await createSession('bob@b.test'), vera = await createSession('vera@v.test'), adam = await createSession('adam@ad.test');
const grant = async (sid: string) => put('stepup:' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('pg step-up|' + sid)))].map((x) => x.toString(16).padStart(2, '0')).join(''), '1');
const hasGrant = async (sid: string) => kv.has('stepup:' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('pg step-up|' + sid)))].map((x) => x.toString(16).padStart(2, '0')).join(''));

const beat = async (lc: any, cid: string, body: Record<string, unknown> = {}) => {
  const s = get('sitestatus:' + lc.id); if (s) { s.received_at -= 60_000; put('sitestatus:' + lc.id, s); } // 60 s apart
  const r = await heartbeat(new Request(SITE + '/api/cloud/heartbeat', { method: 'POST', headers: { authorization: 'Bearer ' + lc.token, 'content-type': 'application/json' },
    body: JSON.stringify({ controller_id: cid, site_name: 'whatever', devices: [], ...body }) }));
  return { status: r.status, ...(await r.json()) } as any;
};
const json = async (r: Response) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }) as any;
const post = (fn: any, path: string, cookie: string | null, body: unknown, o: { origin?: string; ct?: string } = {}) => fn(new Request(SITE + path, {
  method: 'POST', headers: { 'content-type': o.ct ?? 'application/json', origin: o.origin ?? SITE, ...(cookie ? { cookie: 'pg_session=' + cookie } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body),
})).then(json);
const install = (cookie: string | null, items: unknown, o = {}) => post(installPost, '/api/account/updates/install', cookie, { items }, o);
const settings = (cookie: string | null, body: unknown, o = {}) => post(settingsPost, '/api/account/updates/settings', cookie, body, o);
const list = async (cookie: string) => json(await listGet(new Request(SITE + '/api/account/updates', { headers: { cookie: 'pg_session=' + cookie } })));

console.log('\nheartbeat ingest');
let hb = await beat(HP, CID, { software: sw({ extra: 1 }) });
check('a beat with software → 200, stored under SiteStatus.software', hb.status === 200 && get('sitestatus:' + HP.id).software?.controller.latest === '0.1.123');
check('no command when nothing was asked', !('command' in hb));
await beat(ACER, CID2, {});
check('an older controller (no software): nothing stored for it, the beat is fine', get('sitestatus:' + ACER.id).software === undefined);
hb = await beat(HP, CID, { software: 'garbage' });
check('a malformed software field never fails the heartbeat (lease still there)', hb.status === 200 && hb.state === 'licensed' && get('sitestatus:' + HP.id).software === undefined);
await beat(HP, CID, { software: sw() });
await beat(BOB, 'e'.repeat(64), { software: sw() });

console.log('\nGET /api/account/updates');
let l = await list(anna);
check('anna sees her two sites (sorted), with role owner', l.status === 200 && l.sites.map((s: any) => s.name).join() === 'Acer,HP' && l.sites.every((s: any) => s.role === 'owner'));
check('never a hostname or e-mail in it', !JSON.stringify(l).includes('hp-prodesk') && !JSON.stringify(l).includes('anna@') && !JSON.stringify(l).includes(HP.token));
check('bob sees only his own', (await list(bob)).sites.map((s: any) => s.name).join() === 'Bob');
const vl = await list(vera);
check('vera (viewer) sees HP as viewer, nothing else', vl.sites.length === 1 && vl.sites[0].name === 'HP' && vl.sites[0].role === 'viewer');
check('no session → 401', (await listGet(new Request(SITE + '/api/account/updates'))).status === 401);

console.log('\nPOST install: roles, step-up, CSRF');
const ITEM = [{ site_id: HP.id, component: 'controller' }];
check('no session → 401', (await install(null, ITEM)).status === 401);
check('another origin → 403', (await install(anna, ITEM, { origin: 'https://evil.example' })).status === 403);
check('not JSON → 415', (await install(anna, ITEM, { ct: 'text/plain' })).status === 415);
check('bad items → 400', (await install(anna, [{ site_id: HP.id, component: 'connector' }])).status === 400 && (await install(anna, [])).status === 400
  && (await install(anna, Array.from({ length: 21 }, (_, i) => ({ site_id: HP.id + i, component: 'controller' })))).status === 400);
await grant(bob);
let r = await install(bob, ITEM);
check('stranger (bob) → 404, nothing asked', r.status === 404 && !kv.has('updreq:' + HP.id));
check('…and his step-up is not used up by it', await hasGrant(bob));
r = await install(bob, [{ site_id: BOB.id, component: 'controller' }, ...ITEM]);
check('his own site + anna\'s in one list → 404 for all of it, his own not started either', r.status === 404 && !kv.has('updreq:' + BOB.id));
await grant(vera);
r = await install(vera, ITEM);
check('viewer (vera) → 403, nothing asked', r.status === 403 && r.error === 'forbidden' && !kv.has('updreq:' + HP.id));
r = await install(anna, ITEM);
check('owner without a step-up → 403 step_up, nothing asked', r.status === 403 && r.error === 'step_up' && !kv.has('updreq:' + HP.id));
await grant(anna);
r = await install(anna, ITEM);
const rec = get('updreq:' + HP.id);
check('owner with a step-up → started (the latest version the controller reported)', r.status === 200 && r.results[0].ok && /^[0-9a-f]{32}$/.test(r.results[0].request_id) && rec.version === '0.1.123' && rec.component === 'controller');
check('the request remembers the holder it is for', rec.claimed_by === CID);
check('the step-up is used up', !(await hasGrant(anna)));
check('a second install right after needs a new step-up', (await install(anna, ITEM)).error === 'step_up');
check('KV TTL 1 day', process.env.KV_BACKEND !== 'kv' || Math.abs((kvExp.get('updreq:' + HP.id) ?? 0) - (Math.floor(Date.now() / 1000) + UPD_TTL_S)) <= 2);
check('audited: update.request with who and what', (await listAudit(50)).some((a: any) => a.action === 'update.request' && a.actor === 'anna@a.test' && a.license_id === HP.id && /0\.1\.122 → 0\.1\.123/.test(a.detail)));
l = await list(anna);
check('GET shows it as pending, without who asked', l.sites.find((s: any) => s.id === HP.id).pending.request.id === rec.id && !JSON.stringify(l).includes('"by"') && !JSON.stringify(l).includes('claimed_by'));

console.log('\nstep-up: checked and used up in one step');
await grant(anna);
kv.delete('updreq:' + HP.id);
const both = await Promise.all([install(anna, ITEM), install(anna, ITEM)]);
check('two parallel installs on one confirmation: exactly one gets through, the other → 403 step_up',
  both.filter((x: any) => x.status === 200).length === 1 && both.filter((x: any) => x.error === 'step_up').length === 1, JSON.stringify(both.map((x: any) => x.status)));
check('…and the grant is gone', !(await hasGrant(anna)));

console.log('\nthe heartbeat reply: the signed command');
hb = await beat(HP, CID, { software: sw() });
const cmd = await verifyCmd(hb.command);
const req1 = get('updreq:' + HP.id);
check('reply carries `command`, prefix pgupd1.', typeof hb.command === 'string' && hb.command.startsWith('pgupd1.'));
check('it verifies with the lease public key over "pgupd1.<body>"', !!cmd);
check('bound to the holder\'s controller id and this site', cmd?.controller_id === CID && cmd.site_id === HP.id && cmd.v === 1 && cmd.typ === 'upd');
check('the request: id, component, version (no "by")', cmd?.request.id === req1.id && cmd.request.version === '0.1.123' && cmd.request.component === 'controller' && !('by' in cmd.request) && !('claimed_by' in cmd.request));
check('seq = the controller\'s applied_seq when no setting is pending', cmd?.seq === 0);
check(`fresh iat, exp = iat + ${UPD_CMD_LIFE_S} (≤ 600)`, Math.abs(cmd.iat - Date.now() / 1000) < 5 && cmd.exp - cmd.iat === UPD_CMD_LIFE_S && UPD_CMD_LIFE_S <= 600);
check('a flipped signature byte fails', (await verifyCmd(((t: string, i: number) => t.slice(0, i) + (t[i] === 'A' ? 'B' : 'A') + t.slice(i + 1))(hb.command, hb.command.length - 10))) === null);
check('it never passes as an SSO statement (other prefix)', !hb.command.startsWith('pgsso1.'));
const lease = hb.lease as string;
check('…nor is a lease ever a command (the lease has no prefix)', (await verifyCmd(lease)) === null);
await new Promise((res) => setTimeout(res, 1100));
const hb2 = await beat(HP, CID, { software: sw({ job: { id: req1.id, component: 'controller', state: 'downloading', version: '0.1.123', message: '', at: 1 } }) });
const cmd2 = await verifyCmd(hb2.command);
check('next beat (job running): signed again with a fresh iat', !!cmd2 && cmd2.iat > cmd.iat && cmd2.request.id === req1.id);
const other = await beat(ACER, CID2, { software: sw() });
check('another site of the same owner gets nothing', !('command' in other));
const copy = await beat(HP, 'f'.repeat(64), { software: sw() });
check('a copy of the controller (other hardware id, same token) gets no command', !('command' in copy));

// a fetch spy: which store calls touch a key (KV URL or D1 SQL params)
const realFetch = globalThis.fetch;
let spy: ((what: string, method: string) => void) | null = null;
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  const res = await realFetch(url, init);
  const what = decodeURIComponent(String(url)) + ' ' + String(init.body ?? '');
  const method = init.method === 'PUT' || /INSERT/.test(String(init.body)) ? 'PUT' : init.method === 'DELETE' || /DELETE/.test(String(init.body)) ? 'DELETE' : 'GET';
  spy?.(what, method);
  return res;
};

console.log('\nan older controller (no software in its beat): no read at all');
const touched: string[] = [];
spy = (what) => { if (/upd(req|des):/.test(what)) touched.push(what); };
hb = await beat(HP, CID, {});
spy = null;
check('no updreq/upddes read, no command, the request stays', touched.length === 0 && !('command' in hb) && !!get('updreq:' + HP.id), touched.join(' | ').slice(0, 200));

console.log('\nclearing');
hb = await beat(HP, CID, { software: sw({ job: { id: 'a'.repeat(32), component: 'controller', state: 'done', version: '0.1.123', message: '', at: 1 } }) });
check('a done job with another id does not clear it', !!get('updreq:' + HP.id) && !!hb.command);
hb = await beat(HP, CID, { software: sw({ job: { id: req1.id, component: 'controller', state: 'done', version: '0.1.123', message: '', at: 1 } }) });
check('job.id == request.id and done → request cleared, no command', !kv.has('updreq:' + HP.id) && !('command' in hb));
const R = { id: 'c'.repeat(32), component: 'os' as const, version: '0.1.108' };
const job = (state: string) => parseSoftware(sw({ job: { id: R.id, component: 'os', state, version: '', message: '', at: 1 } }))!;
check('…also on failed and refused', requestDone(R, job('failed')) && requestDone(R, job('refused')));
check('…not on staged_waiting (keeps sending)', !requestDone(R, job('staged_waiting')));
check('done when the controller already runs that version or newer (no job needed)', requestDone(R, parseSoftware(sw({ os: { version: '0.1.108', latest: '', available: false } }))!)
  && requestDone(R, parseSoftware(sw({ os: { version: '0.1.110', latest: '', available: false } }))!) && !requestDone(R, parseSoftware(sw({ os: { version: '0.1.107', latest: '0.1.108', available: true } }))!));
check('versions compare per number (0.1.10 > 0.1.9)', cmpVersion('0.1.10', '0.1.9') === 1 && cmpVersion('0.2.0', '0.1.99') === 1 && cmpVersion('0.1.9', '0.1.9') === 0);
put('updreq:' + HP.id, { ...R, component: 'controller', version: '0.1.123', by: 'x', at: Date.now(), claimed_by: CID });
hb = await beat(HP, CID, { software: sw({ controller: { version: '0.1.123', latest: '0.1.123', available: false } }) });
check('heartbeat: reported version >= requested → request cleared (stuck job ids never block it)', !kv.has('updreq:' + HP.id) && !('command' in hb));

console.log('\nexpiry: not picked up in 30 minutes');
put('updreq:' + HP.id, { id: R.id, component: 'controller', version: '0.1.123', by: 'x', at: Date.now() - 31 * 60_000, claimed_by: CID });
hb = await beat(HP, CID, { software: sw() });
check('no job with its id after 30 min → not sent any more', !('command' in hb) && !!get('updreq:' + HP.id));
l = await list(anna);
let hpSite = l.sites.find((s: any) => s.id === HP.id);
check('the page marks it expired; the row says "Request expired · try again" and offers Update again', hpSite.pending.request.expired === true
  && rowFor(hpSite, 'controller').state === 'Request expired · try again' && rowFor(hpSite, 'controller').canUpdate);
check('…a request a job carries is never expired', !requestExpired({ id: R.id, at: 0 }, parseSoftware(sw({ job: { id: R.id, component: 'controller', state: 'staged_waiting', version: '', message: '', at: 1 } }))));
await grant(anna);
r = await install(anna, ITEM);
check('Update again replaces the expired request with a new one', r.results[0].ok && r.results[0].request_id !== R.id && get('updreq:' + HP.id).id === r.results[0].request_id);
kv.delete('updreq:' + HP.id);

console.log('\nrace: the heartbeat never deletes a change written meanwhile');
const A = { id: 'a1'.repeat(16), component: 'controller', version: '0.1.123', by: 'x', at: Date.now(), claimed_by: CID };
const B = { ...A, id: 'b2'.repeat(16) };
put('updreq:' + HP.id, A);
let injected = false;
spy = (what, method) => { if (!injected && method === 'GET' && what.includes('updreq:' + HP.id)) { injected = true; put('updreq:' + HP.id, B); } };
hb = await beat(HP, CID, { software: sw({ job: { id: A.id, component: 'controller', state: 'done', version: '0.1.123', message: '', at: 1 } }) });
spy = null;
check('A finished, but an install wrote B right after the beat read A → B is kept', injected && get('updreq:' + HP.id)?.id === B.id);
hb = await beat(HP, CID, { software: sw() });
check('…and B goes out with the next beat', (await verifyCmd(hb.command))?.request.id === B.id);
kv.delete('updreq:' + HP.id);
put('upddes:' + HP.id, { seq: 3, desired: { channel: 'stable' }, claimed_by: CID, at: Date.now() });
injected = false;
spy = (what, method) => { if (!injected && method === 'GET' && what.includes('upddes:' + HP.id)) { injected = true; put('upddes:' + HP.id, { seq: 4, desired: { channel: 'stable', auto_update: true }, claimed_by: CID, at: Date.now() }); } };
hb = await beat(HP, CID, { software: sw({ applied_seq: 3 }) });
spy = null;
check('desired seq 3 applied, but seq 4 was written meanwhile → seq 4 is kept', injected && get('upddes:' + HP.id)?.seq === 4);
kv.delete('upddes:' + HP.id);
(globalThis as any).fetch = realFetch;

console.log('\nthe licence moved to another controller');
put('updreq:' + HP.id, { ...A, claimed_by: 'f'.repeat(64) });
put('upddes:' + HP.id, { seq: 9, desired: { channel: 'beta' }, claimed_by: 'f'.repeat(64), at: Date.now() });
l = await list(anna);
check('the page does not show what was asked for the former holder', !l.sites.find((s: any) => s.id === HP.id).pending);
hb = await beat(HP, CID, { software: sw() });
check('the holder\'s beat drops both, no command', !('command' in hb) && !kv.has('updreq:' + HP.id) && !kv.has('upddes:' + HP.id));

console.log('\nPOST settings');
check('viewer → 403', (await settings(vera, { site_id: HP.id, channel: 'stable' })).status === 403);
check('stranger → 404', (await settings(bob, { site_id: HP.id, channel: 'stable' })).status === 404);
check('owner without step-up → 403 step_up', (await settings(anna, { site_id: HP.id, channel: 'stable' })).error === 'step_up');
check('bad channel / nothing to change → 400', (await settings(anna, { site_id: HP.id, channel: 'nightly' })).status === 400 && (await settings(anna, { site_id: HP.id })).status === 400);
await grant(adam);
r = await settings(adam, { site_id: HP.id, channel: 'test' });
check('a channel the controller does not offer (Early access) → 409', r.status === 409 && r.error === 'channel_not_offered');
r = await settings(adam, { site_id: HP.id, channel: 'stable', auto_update: false });
let srec = get('upddes:' + HP.id);
check('admin (shared) with step-up → saved as desired, seq above applied_seq, for this holder', r.status === 200 && srec.desired.channel === 'stable' && srec.desired.auto_update === false && srec.seq === 1 && srec.claimed_by === CID);
check('settings do not use up the step-up', await hasGrant(adam));
check('audited: update.settings', (await listAudit(50)).some((a: any) => a.action === 'update.settings' && a.actor === 'adam@ad.test' && /admin/.test(a.detail)));
hb = await beat(HP, CID, { software: sw({ applied_seq: 0 }) });
const c3 = await verifyCmd(hb.command);
check('the command carries desired + seq', c3?.desired.channel === 'stable' && c3.desired.auto_update === false && c3.seq === 1 && !c3.request);
hb = await beat(HP, CID, { software: sw({ applied_seq: 1, channel: 'stable', auto_update: false }) });
check('applied_seq >= seq → desired cleared, no command', !kv.has('upddes:' + HP.id) && !('command' in hb));
await beat(HP, CID, { software: sw({ applied_seq: 7 }) });
await settings(adam, { site_id: HP.id, auto_update: true });
check('after the record is gone, a new change still goes above the controller\'s applied_seq (7 → 8)', get('upddes:' + HP.id).seq === 8);
hb = await beat(HP, CID, { software: sw({ applied_seq: 7, cloud_allowed: false }) });
check('controller turned cloud updates off → no command, record dropped', !('command' in hb) && !kv.has('upddes:' + HP.id));
await grant(anna);
r = await install(anna, ITEM);
check('…and install answers the reason per item (not started)', r.status === 200 && r.results[0].ok === false && r.results[0].reason === 'cloud_off');
check('the step-up was still used up (one confirmation per press)', !(await hasGrant(anna)));

console.log('\nUpdate all: one step-up covers the whole list');
await beat(HP, CID, { software: sw() });
await beat(ACER, CID2, { software: sw({ controller: { version: '0.1.121', latest: '0.1.123', available: true } }) });
await grant(anna);
r = await install(anna, [{ site_id: HP.id, component: 'controller' }, { site_id: ACER.id, component: 'controller' }]);
check('two sites started with one confirmation', r.status === 200 && r.results.length === 2 && r.results.every((x: any) => x.ok) && !!get('updreq:' + HP.id) && !!get('updreq:' + ACER.id));
const s0 = get('sitestatus:' + ACER.id); s0.received_at = Date.now() - 600_000; put('sitestatus:' + ACER.id, s0);
kv.delete('updreq:' + ACER.id);
await grant(anna);
r = await install(anna, [{ site_id: ACER.id, component: 'controller' }]);
check('an offline site is not started (reason offline)', r.results[0].ok === false && r.results[0].reason === 'offline' && !kv.has('updreq:' + ACER.id));
await grant(anna);
r = await install(anna, [{ site_id: HP.id, component: 'os' }]);
check('PG OS without an update → not started', r.results[0].ok === false);
r = await install(anna, [{ site_id: HP.id, component: 'controller' }]);
check('(no step-up left: the PG OS press used it)', r.error === 'step_up');
kv.delete('updreq:' + HP.id);
await beat(HP, CID, { software: sw() });
const broken = lic('upd-broken', 'anna@a.test', { site_name: 'Broken', claimed_by: '9'.repeat(64) }); seed(broken);
await beat(broken, '9'.repeat(64), { software: sw() });
put('updreq:' + broken.id, '{not json'); // a damaged record reads as none: still per-site, never a 500
await grant(anna);
r = await install(anna, [{ site_id: HP.id, component: 'controller' }, { site_id: broken.id, component: 'controller' }]);
check('a per-site outcome for every item, no 500 after the confirmation was used', r.status === 200 && r.results.length === 2 && r.results.every((x: any) => typeof x.ok === 'boolean'));

done();
