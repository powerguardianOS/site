// CLOUD-UPD V1: the Updates tab in a phone browser (WebKit iPhone, 390 px) and on a desktop width.
//   cd tests/e2e && npm install && PATH=~/dev/.tools/node/bin:$PATH node updates.e2e.mjs [shot-dir]
// By software: banner + Update everything, filter chips, Controller card with Update all (n), PG OS card without it;
// rows with the online dot, site name (never a hostname), current → latest, Channel · Auto, Update / Up to date / job
// state; offline greyed with "Last seen", cloud updates off, an older controller. Update → inline confirmation in the row
// → the account's step-up inline (here: e-mail code, two-step off) → "Requested · starts within a minute" → the real
// heartbeat answers with a signed pgupd1 command → "Updating…". Channel · Auto panel inline. A viewer sees it all
// read-only. By device. No sideways scrolling, no dialogs. Demo data only; screenshots carry a DEMO label.
import { webkit, devices } from 'playwright';
import { mkdirSync } from 'node:fs';
import { randomBytes, createPublicKey, verify as edVerify } from 'node:crypto';
import { startStack, check, result, hydrated, noSideScroll, BASE, IPHONE_UA } from './stack.mjs';

const SHOTS = (process.argv[2] ?? new URL('./shots/', import.meta.url).pathname).replace(/\/?$/, '/'); mkdirSync(SHOTS, { recursive: true });
const OWNER = 'owner@example.test', VIEWER = 'viewer@example.test', ADMIN = 'adam@example.test';
const stack = await startStack();
const now = Date.now(), DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const CID = { hp: '1a'.repeat(32), acer: '2b'.repeat(32), lab: '3c'.repeat(32), old: '4d'.repeat(32), off: '5e'.repeat(32) };
const L = (id, o) => ({ id, email: OWNER, plan: 'pro', site_id: 'default-site', connector_limit: 5, expires_at: null, status: 'active', notes: '',
  created_at: iso(now - 40 * DAY), token: 'tok-' + id + '-' + 'a'.repeat(24), ...o });
const licenses = [
  L('lic-hp', { site_name: 'HP', claimed_by: CID.hp, claimed_hostname: 'hp-prodesk-400' }),
  L('lic-acer', { site_name: 'Acer', claimed_by: CID.acer, claimed_hostname: 'acer-veriton' }),
  L('lic-lab', { site_name: 'Lab', claimed_by: CID.lab, claimed_hostname: 'lab-box' }),
  L('lic-old', { site_name: 'Branch Utrecht', claimed_by: CID.old, claimed_hostname: 'old-box' }),
  L('lic-off', { site_name: 'Warehouse', claimed_by: CID.off, claimed_hostname: 'wh-box' }),
  L('lic-other', { email: 'someone@else.test', site_name: 'Not yours', claimed_by: '6f'.repeat(32) }),
];
for (const l of licenses) { stack.kv.set('license:' + l.id, JSON.stringify(l)); stack.kv.set('index:token:' + l.token, l.id); }
stack.kv.set('index:all', JSON.stringify(licenses.map((l) => l.id)));
const sw = (o = {}) => ({ v: 1, controller: { version: '0.1.122', latest: '0.1.123', available: true }, os: { version: '0.1.107', latest: '', available: false },
  channel: 'stable', channels: ['stable', 'beta'], auto_update: false, window: { enabled: true, start: '02:00', end: '05:00', tz: 'Europe/Amsterdam' },
  cloud_allowed: true, checked_at: Math.floor(now / 1000), blocked: '', applied_seq: 0, ...o });
const status = (o) => ({ site_name: 'default-site', controller_version: '0.1.122', devices: [], received_at: Date.now(), model: 'Mini PC', ...o });
const STATUS = {
  'lic-hp': status({ model: 'HP ProDesk 400 G3 DM', software: sw() }),
  'lic-acer': status({ model: 'Acer Veriton L4620G', software: sw({ channel: 'beta', channels: ['stable', 'beta', 'test'], auto_update: true, os: { version: '0.1.107', latest: '0.1.108', available: true } }) }),
  'lic-lab': status({ software: sw(), received_at: now - 3 * 3600_000 }),
  'lic-old': status({ controller_version: '0.1.119' }),
  'lic-off': status({ software: sw({ cloud_allowed: false }) }),
};
// keep the online ones online (3 missed beats = offline) for as long as the run takes
const fresh = () => { for (const [id, s] of Object.entries(STATUS)) {
  const cur = stack.kv.get('sitestatus:' + id); const base = cur ? JSON.parse(cur) : s;
  stack.kv.set('sitestatus:' + id, JSON.stringify({ ...base, received_at: id === 'lic-lab' ? s.received_at : Date.now() }));
} };
fresh();
const share = (email, role) => {
  stack.kv.set(`share:lic-hp:${email}`, JSON.stringify({ site_id: 'lic-hp', owner_email: OWNER, email, role, state: 'active', invite_hash: null,
    invited_at: iso(now - DAY), invite_expires_at: iso(now + 6 * DAY), accepted_at: iso(now - DAY), expires_at: null }));
  stack.kv.set(`shares:by-email:${email}`, JSON.stringify(['lic-hp']));
};
share(VIEWER, 'viewer'); share(ADMIN, 'admin');
// the admin has a passkey: the confirmation button says so
stack.kv.set('passkeys:' + ADMIN, JSON.stringify({ handle: 'h', creds: [{ id: 'cred1', name: 'iPhone', created_at: iso(now - DAY), last_used_at: null, synced: true, publicKey: 'x', counter: 0, transports: [] }] }));
const session = (email) => { const sid = randomBytes(32).toString('hex'); stack.kv.set('session:' + sid, JSON.stringify({ email, expires: now + DAY })); return { name: 'pg_session', value: sid, domain: 'localhost', path: '/', httpOnly: true, secure: true, sameSite: 'Lax' }; };

const demo = (page) => page.evaluate(() => {
  const b = document.createElement('div');
  b.textContent = 'DEMO';
  b.style.cssText = 'position:fixed;top:10px;right:10px;z-index:9999;padding:3px 9px;border-radius:6px;background:#f59e0b;color:#000;font:700 11px/1.4 system-ui;letter-spacing:.12em';
  document.body.appendChild(b);
  document.querySelectorAll('nextjs-portal').forEach((e) => e.remove());
});
const lastCode = async (to, n) => {
  for (let i = 0; i < 100; i++) { const m = stack.mails.filter((x) => x.to === to); if (m.length >= n) return m.at(-1).text.match(/code is: (\d{6})/)?.[1]; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('no code for ' + to);
};
const unb = (s) => Buffer.from(s, 'base64url');
const pubKey = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(stack.rawPub, 'base64')]), format: 'der', type: 'spki' });
const verifyCmd = (t) => { const i = t.lastIndexOf('.'); return t.startsWith('pgupd1.') && edVerify(null, Buffer.from(t.slice(0, i)), pubKey, unb(t.slice(i + 1))) ? JSON.parse(unb(t.slice(7, i)).toString()) : null; };

const browser = await webkit.launch();
const dialogs = [];
try {
  const phone = await browser.newContext({ ...devices['iPhone 15'], viewport: { width: 390, height: 844 }, userAgent: IPHONE_UA, ignoreHTTPSErrors: true, timezoneId: 'Europe/Amsterdam' });
  await phone.addCookies([session(OWNER)]);
  const page = await phone.newPage();
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
  await page.goto(BASE + '/account/updates');
  await hydrated(page, '#view-software');
  const row = (site, comp) => page.locator(`.upd-row[data-site=${site}][data-component=${comp}]`);

  console.log('tabs and header');
  check('tabs Sites · Updates · Account, Updates is the current one', (await page.locator('#account-tabs a').allTextContents()).join('|') === 'Sites|Updates|Account'
    && (await page.locator('#account-tabs a[aria-current=page]').textContent()) === 'Updates');
  check('"By software | By device" toggle, By software on', (await page.locator('#view-software').getAttribute('aria-pressed')) === 'true' && await page.locator('#view-device').isVisible());
  check('390 px: no sideways scrolling', await noSideScroll(page));

  console.log('\nby software');
  const banner = await page.locator('#upd-banner').innerText();
  check('banner: "3 updates available · on 2 of 4 sites online" + Update everything', /3 updates available/.test(banner) && /on 2 of 4 sites online/.test(banner) && await page.locator('#upd-everything').isVisible(), banner);
  check('filter chips: All, Update available (3), Offline (1), Channel, Auto-update, Sites', /All[\s\S]*Update available \(3\)[\s\S]*Offline \(1\)[\s\S]*Channel: any[\s\S]*Auto-update: any[\s\S]*Sites: all/.test(await page.locator('#upd-filters').innerText()));
  check('Controller card: "Update all (2)"; PG OS card: no Update all', (await page.locator('.upd-card[data-component=controller] .upd-all').textContent()) === 'Update all (2)' && await page.locator('.upd-card[data-component=os] .upd-all').count() === 0);
  const hp = row('lic-hp', 'controller');
  check('HP: online dot, "0.1.122 → 0.1.123", "Channel Official · Auto Off", Update', (await hp.locator('.upd-ver').textContent()) === '0.1.122 → 0.1.123'
    && /Channel Official · Auto Off/.test(await hp.locator('.upd-chan').textContent()) && await hp.locator('.upd-btn').isVisible() && await hp.locator('.bg-\\[\\#00C66F\\]').count() > 0);
  check('HP PG OS: "Up to date"', (await row('lic-hp', 'os').locator('.upd-ok').textContent()) === 'Up to date');
  check('Acer PG OS: 0.1.107 → 0.1.108 with its own Update', (await row('lic-acer', 'os').locator('.upd-ver').textContent()) === '0.1.107 → 0.1.108' && await row('lic-acer', 'os').locator('.upd-btn').isVisible());
  const lab = row('lic-lab', 'controller');
  check('offline Lab: greyed, "Last seen 3 h ago", no button', (await lab.getAttribute('class')).includes('opacity-60') && (await lab.innerText()).includes('Last seen 3 h ago') && await lab.locator('button.upd-btn').count() === 0);
  check('cloud updates off: says so, no button', (await row('lic-off', 'controller').innerText()).includes('Updates from PG Cloud are turned off on this controller') && await row('lic-off', 'controller').locator('button.upd-btn').count() === 0);
  check('older controller: "Update this controller to 0.1.123 or later to manage updates here"', (await row('lic-old', 'controller').innerText()).includes('Update this controller to 0.1.123 or later to manage updates here'));
  const body = await page.locator('body').innerText();
  check('never a hostname, never another tenant', !/hp-prodesk|acer-veriton|lab-box|Not yours|default-site/.test(body));
  await page.locator('#f-available').click();
  check('chip "Update available": only rows with an update', await page.locator('.upd-row').count() === 3 && await page.locator('.upd-row[data-kind=available]').count() === 3);
  await page.locator('#f-all').click();
  await demo(page);
  await page.screenshot({ path: SHOTS + 'cloud-upd-iphone.png', fullPage: true });

  console.log('\nUpdate → inline confirmation → step-up → requested');
  await hp.locator('.upd-btn').click();
  const conf = hp.locator('.upd-confirm');
  check('the confirmation opens inside the HP row', await conf.isVisible() && /HP · update the controller to 0\.1\.123\?/.test(await conf.innerText()) && /Guarding continues/.test(await conf.innerText()));
  check('Cancel + "Confirm" (this account has no passkey; with one it says "Confirm with passkey")', await conf.locator('.upd-cancel').isVisible() && (await conf.locator('.upd-go').textContent()) === 'Confirm');
  check('confirmation open: no sideways scrolling', await noSideScroll(page));
  await conf.locator('.upd-cancel').click();
  check('Cancel closes it, nothing asked', await hp.locator('.upd-confirm').count() === 0 && !stack.kv.get('updcmd:lic-hp'));
  await hp.locator('.upd-btn').click();
  const mails0 = stack.mails.filter((m) => m.to === OWNER).length;
  await hp.locator('.upd-go').click();
  await page.locator('#step-up-code').waitFor();
  check('no step-up yet → the account\'s step-up appears inline in the row (two-step off: e-mail code)', await hp.locator('#step-up').isVisible() && /We sent a code to/.test(await hp.locator('#step-up-text').innerText()));
  check('nothing asked before the confirmation', !stack.kv.get('updcmd:lic-hp'));
  await demo(page);
  await hp.screenshot({ path: SHOTS + 'cloud-upd-iphone-confirm.png' });
  check('step-up open: no sideways scrolling', await noSideScroll(page));
  await page.fill('#step-up-code', await lastCode(OWNER, mails0 + 1));
  await page.locator('#step-up-go').click();
  await hp.locator('.upd-state', { hasText: 'Requested · starts within a minute' }).waitFor({ timeout: 10_000 });
  const rec = JSON.parse(stack.kv.get('updcmd:lic-hp') ?? 'null');
  check('confirmed → "Requested · starts within a minute", button gone', !!rec?.request && await hp.locator('.upd-btn').count() === 0);
  check('exactly one code mail was sent', stack.mails.filter((m) => m.to === OWNER).length === mails0 + 1);

  console.log('\nthe controller\'s next heartbeat');
  const st = JSON.parse(stack.kv.get('sitestatus:lic-hp')); st.received_at = Date.now() - 60_000; stack.kv.set('sitestatus:lic-hp', JSON.stringify(st));
  const hb = await phone.request.post(BASE + '/api/cloud/heartbeat', { headers: { authorization: 'Bearer ' + licenses[0].token, 'content-type': 'application/json' },
    data: { controller_id: CID.hp, site_name: 'HP', devices: [], software: sw({ job: { id: rec.request.id, component: 'controller', state: 'downloading', version: '0.1.123', message: '', at: Math.floor(Date.now() / 1000) } }) } });
  const reply = await hb.json();
  const cmd = reply.command ? verifyCmd(reply.command) : null;
  check('the reply carries a pgupd1 command that verifies with the lease public key', hb.status() === 200 && !!cmd, JSON.stringify(reply).slice(0, 120));
  check('…bound to HP\'s controller and site, with the request', cmd?.controller_id === CID.hp && cmd.site_id === 'lic-hp' && cmd.request.id === rec.request.id && cmd.request.version === '0.1.123');
  await hp.locator('.upd-state', { hasText: 'Updating…' }).waitFor({ timeout: 15_000 });
  check('the page follows by itself: "Updating…"', true);

  console.log('\nChannel · Auto inline');
  fresh();
  const acer = row('lic-acer', 'controller');
  await acer.locator('.upd-chan').click();
  const panel = acer.locator('.upd-settings');
  check('the panel opens in the Acer row: Official / Release candidate / Early access + switch', await panel.isVisible()
    && /Official[\s\S]*Release candidate[\s\S]*Early access[\s\S]*Update automatically[\s\S]*In the controller's maintenance window/.test(await panel.innerText()));
  check('Early access selectable here (the controller offers it)', await panel.locator('input[value=test]').isEnabled());
  check('panel open: no sideways scrolling', await noSideScroll(page));
  const mails1 = stack.mails.filter((m) => m.to === OWNER).length;
  await panel.locator('input[value=stable]').click();
  await page.locator('#step-up-code').waitFor();
  check('the step-up was used up by the install: confirm again, inline in the panel', await panel.locator('#step-up').isVisible());
  await page.fill('#step-up-code', await lastCode(OWNER, mails1 + 1));
  await page.locator('#step-up-go').click();
  await panel.locator('.upd-msg', { hasText: 'Sent' }).waitFor({ timeout: 10_000 });
  const acRec = JSON.parse(stack.kv.get('updcmd:lic-acer') ?? 'null');
  check('saved as desired channel Official, "Sent · the controller applies it within a minute"', acRec?.desired?.channel === 'stable');
  await panel.locator('.upd-done').click();
  check('Done closes the panel; the row shows Official (on its way)', await acer.locator('.upd-settings').count() === 0 && /Channel Official/.test(await acer.locator('.upd-chan').textContent()));
  await row('lic-hp', 'controller').locator('.upd-chan').click();
  check('HP (offers Official + Release candidate only): Early access disabled', !(await row('lic-hp', 'controller').locator('input[value=test]').isEnabled()));
  await row('lic-hp', 'controller').locator('.upd-done').click();

  console.log('\nby device');
  await page.locator('#view-device').click();
  const devs = page.locator('.upd-dev');
  check('one line per controller, "Controller · <model>", Update to 0.1.123', await devs.count() === 5
    && /Controller · Acer Veriton L4620G/.test(await page.locator('.upd-dev[data-site=lic-acer]').innerText())
    && (await page.locator('.upd-dev[data-site=lic-acer] .upd-btn').textContent()) === 'Update to 0.1.123');
  check('chips All (5), Controllers (5), Connectors (0), Update available, Offline (1)', /All \(5\)[\s\S]*Controllers \(5\)[\s\S]*Connectors \(0\)[\s\S]*Update available \(\d\)[\s\S]*Offline \(1\)/.test(await page.locator('#dev-filters').innerText()));
  check('by device: no sideways scrolling', await noSideScroll(page));
  await page.locator('.upd-dev[data-site=lic-acer] .upd-btn').click();
  check('Update in a device line opens the same inline confirmation', await page.locator('.upd-dev[data-site=lic-acer] .upd-confirm').isVisible());
  await page.locator('.upd-dev[data-site=lic-acer] .upd-cancel').click();
  await demo(page);
  await page.screenshot({ path: SHOTS + 'cloud-upd-iphone-devices.png', fullPage: true });

  console.log('\nviewer: everything, read-only');
  fresh();
  const vctx = await browser.newContext({ ...devices['iPhone 15'], viewport: { width: 390, height: 844 }, userAgent: IPHONE_UA, ignoreHTTPSErrors: true });
  await vctx.addCookies([session(VIEWER)]);
  const vp = await vctx.newPage();
  vp.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
  await vp.goto(BASE + '/account/updates');
  await hydrated(vp, '#view-software');
  const vrow = vp.locator('.upd-row[data-site=lic-hp][data-component=controller]');
  check('the viewer sees HP only (shared), with its versions and channel', await vp.locator('.upd-row[data-component=controller]').count() === 1 && /0\.1\.12\d/.test(await vrow.innerText()) && /Channel Official/.test(await vrow.innerText()));
  check('no Update, no Update all, no Update everything, Channel · Auto is plain text', await vp.locator('button.upd-btn, .upd-all, #upd-everything, button.upd-chan').count() === 0);
  check('viewer at 390 px: no sideways scrolling', await noSideScroll(vp));
  await demo(vp);
  await vp.screenshot({ path: SHOTS + 'cloud-upd-iphone-viewer.png', fullPage: true });
  const forced = await vp.evaluate(async () => (await fetch('/api/account/updates/install', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ site_id: 'lic-hp', component: 'os' }] }) })).status);
  check('…and the API refuses the viewer (403)', forced === 403);
  await vctx.close();

  console.log('\nadmin with a passkey');
  fresh();
  const actx = await browser.newContext({ ...devices['iPhone 15'], viewport: { width: 390, height: 844 }, userAgent: IPHONE_UA, ignoreHTTPSErrors: true });
  await actx.addCookies([session(ADMIN)]);
  const ap = await actx.newPage();
  await ap.goto(BASE + '/account/updates');
  await hydrated(ap, '#view-software');
  await ap.locator('.upd-row[data-site=lic-acer]').count();
  const arow = ap.locator('.upd-row[data-site=lic-hp][data-component=os]');
  check('an admin of a shared site sees its rows with buttons where there is something to do', await ap.locator('.upd-row[data-site=lic-hp]').count() === 2 && await arow.locator('.upd-ok').count() === 1);
  await actx.close();

  console.log('\ndesktop width');
  fresh();
  const desk = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
  await desk.addCookies([session(OWNER)]);
  const dp = await desk.newPage();
  await dp.goto(BASE + '/account/updates');
  await hydrated(dp, '#view-software');
  check('columns: last seen shown per row', await dp.locator('.upd-row[data-site=lic-acer][data-component=controller] .upd-seen').isVisible() && (await dp.locator('.upd-row[data-site=lic-lab][data-component=controller] .upd-seen').textContent()) === 'Last seen 3 h ago');
  await demo(dp);
  await dp.screenshot({ path: SHOTS + 'cloud-upd-desktop.png', fullPage: true });
  await desk.close();

  check('/account and /account/updates share one route: an unknown /account/… is 404', (await page.request.get(BASE + '/account/nope')).status() === 404 && (await page.request.get(BASE + '/account/updates/x')).status() === 404);
  check('no dialog (alert/confirm) anywhere', dialogs.length === 0, dialogs.join(' | '));
  check('My sites still has the tabs, Sites current', await (async () => { await page.goto(BASE + '/account'); return (await page.locator('#account-tabs a[aria-current=page]').textContent()) === 'Sites'; })());
} catch (e) {
  check('script error', false, String(e?.stack ?? e).slice(0, 600));
  console.log(stack.log.text.slice(-3000));
} finally {
  await browser.close();
  stack.stop();
  const { passed, failed } = result();
  console.log(`\n${passed} passed, ${failed} failed`);
  setTimeout(() => process.exit(failed ? 1 : 0), 300);
}
