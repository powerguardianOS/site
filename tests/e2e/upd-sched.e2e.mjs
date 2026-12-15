// UPD-SCHED S3: the planned update and the update window on the Updates tab, in a phone browser (WebKit iPhone, 390 px).
//   cd tests/e2e && npm install && node upd-sched.e2e.mjs [shot-dir]
// HP has 0.1.130 planned (site time, Europe/Amsterdam) with Reschedule / Cancel update / Install now; Acer's plan is
// paused by PowerGuardian; Lab plans a security fix (no Cancel). Reschedule → inline date/time picker inside the
// controller's bounds → the account's step-up inline → "Moving to …" → the heartbeat answers with request.reschedule_at.
// Cancel update → inline "Skip 0.1.130?". The Channel panel holds the window: days + times, Save window, and "Same window
// for all sites (n)". An admin of a shared site sees the plan and the window but changes neither. No dialogs, no
// sideways scrolling. Demo data only.
import { webkit, devices } from 'playwright';
import { mkdirSync } from 'node:fs';
import { randomBytes, createPublicKey, verify as edVerify } from 'node:crypto';
import { startStack, check, result, hydrated, noSideScroll, BASE, IPHONE_UA } from './stack.mjs';

const SHOTS = (process.argv[2] ?? new URL('./shots/', import.meta.url).pathname).replace(/\/?$/, '/'); mkdirSync(SHOTS, { recursive: true });
const OWNER = 'owner@example.test', ADMIN = 'adam@example.test';
const stack = await startStack();
const now = Date.now(), DAY = 86_400_000, NOW = Math.floor(now / 1000);
const iso = (ms) => new Date(ms).toISOString();
const CID = { hp: '1a'.repeat(32), acer: '2b'.repeat(32), lab: '3c'.repeat(32) };
const L = (id, o) => ({ id, email: OWNER, plan: 'pro', site_id: 'default-site', connector_limit: 5, expires_at: null, status: 'active', notes: '',
  created_at: iso(now - 40 * DAY), token: 'tok-' + id + '-' + 'a'.repeat(24), ...o });
const licenses = [
  L('lic-hp', { site_name: 'HP', claimed_by: CID.hp }),
  L('lic-acer', { site_name: 'Acer', claimed_by: CID.acer }),
  L('lic-lab', { site_name: 'Lab', claimed_by: CID.lab }),
];
for (const l of licenses) { stack.kv.set('license:' + l.id, JSON.stringify(l)); stack.kv.set('index:token:' + l.token, l.id); }
stack.kv.set('index:all', JSON.stringify(licenses.map((l) => l.id)));
// a plan at 03:00 site time, two days ahead
const at = (() => { const d = new Date(now + 2 * DAY); return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 2, 0) / 1000); })();
const PLAN = { version: '0.1.130', at, by: '', moved_reason: '', os: false, security: false, held: false, phase_from: 0, min: NOW + 60, max: at + 29 * 86_400 };
const sw = (plan, o = {}) => ({ v: 1, controller: { version: '0.1.129', latest: '0.1.130', available: true }, os: { version: '0.1.107', latest: '', available: false },
  channel: 'stable', channels: ['stable', 'beta'], auto_update: true, window: { enabled: true, start: '02:00', end: '04:00', tz: 'Europe/Amsterdam', days: 'tue,wed' },
  cloud_allowed: true, checked_at: NOW, blocked: '', applied_seq: 0, ...(plan ? { schedule: { ...PLAN, ...plan } } : {}), ...o });
const status = (o) => ({ site_name: 'default-site', controller_version: '0.1.129', devices: [], received_at: Date.now(), model: 'Mini PC', ...o });
const STATUS = {
  'lic-hp': status({ software: sw({ moved_reason: 'power outage during the window' }) }),
  'lic-acer': status({ software: sw({ held: true }) }),
  'lic-lab': status({ software: sw({ security: true, max: NOW + 72 * 3600 }) }),
};
const fresh = () => { for (const [id, s] of Object.entries(STATUS)) {
  const cur = stack.kv.get('sitestatus:' + id); const base = cur ? JSON.parse(cur) : s;
  stack.kv.set('sitestatus:' + id, JSON.stringify({ ...base, received_at: Date.now() }));
} };
fresh();
stack.kv.set(`share:lic-hp:${ADMIN}`, JSON.stringify({ site_id: 'lic-hp', owner_email: OWNER, email: ADMIN, role: 'admin', state: 'active', invite_hash: null,
  invited_at: iso(now - DAY), invite_expires_at: iso(now + 6 * DAY), accepted_at: iso(now - DAY), expires_at: null }));
stack.kv.set(`shares:by-email:${ADMIN}`, JSON.stringify(['lic-hp']));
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
const siteTime = (t) => { // the same words the page uses, in Europe/Amsterdam
  const f = (o) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', ...o }).format(new Date(t * 1000));
  return `${f({ weekday: 'short' })} ${Number(f({ day: 'numeric' }))} ${f({ month: 'short' })} ${f({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`;
};

const browser = await webkit.launch();
const dialogs = [];
try {
  const phone = await browser.newContext({ ...devices['iPhone 15'], viewport: { width: 390, height: 844 }, userAgent: IPHONE_UA, ignoreHTTPSErrors: true, timezoneId: 'America/New_York' });
  await phone.addCookies([session(OWNER)]);
  const page = await phone.newPage();
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
  await page.goto(BASE + '/account/updates');
  await hydrated(page, '#view-software');
  const row = (site) => page.locator(`.upd-row[data-site=${site}][data-component=controller]`);
  const hp = row('lic-hp');

  console.log('the planned update in the row');
  check('HP: "0.1.130 · Planned: <site time>" in the site\'s zone (not the browser\'s)', (await hp.locator('.upd-plan-line').textContent()) === `0.1.130 · Planned: ${siteTime(at)}`, await hp.locator('.upd-plan-line').textContent());
  check('…why it moved', /Moved: power outage during the window\./.test(await hp.locator('.upd-plan-note').textContent()));
  check('…Reschedule, Cancel update, Install now', await hp.locator('.upd-move').isVisible() && await hp.locator('.upd-skip').isVisible() && await hp.locator('.upd-now').isVisible());
  check('Acer: "Paused by PowerGuardian", no buttons', (await row('lic-acer').locator('.upd-plan-line').textContent()) === '0.1.130 · Paused by PowerGuardian' && await row('lic-acer').locator('.upd-move, .upd-skip').count() === 0);
  check('Lab: a security fix can move, not be cancelled', await row('lic-lab').locator('.upd-move').isVisible() && await row('lic-lab').locator('.upd-skip').count() === 0 && /not skipped/.test(await row('lic-lab').locator('.upd-plan-note').textContent()));
  check('the window in the row: "Window Tue, Wed · 02:00–04:00"', (await hp.locator('.upd-window-text').textContent()) === 'Tue, Wed · 02:00–04:00');
  check('390 px: no sideways scrolling', await noSideScroll(page));
  await demo(page);
  await page.screenshot({ path: SHOTS + 'upd-sched-iphone.png', fullPage: true });

  console.log('\nReschedule → inline picker → step-up → on its way → the signed command');
  await hp.locator('.upd-move').click();
  const box = hp.locator('.upd-move-box');
  const input = box.locator('.upd-move-at');
  check('the picker opens in the row, in site time, with the plan\'s bounds', await box.isVisible() && /Europe\/Amsterdam/.test(await box.innerText())
    && !!(await input.getAttribute('min')) && !!(await input.getAttribute('max')));
  check('picker open: no sideways scrolling', await noSideScroll(page));
  const target = at + 86_400 + 3600; // a day later, 04:00 site time
  const local = await page.evaluate((t) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`; }, target);
  await input.fill(local);
  const mails0 = stack.mails.filter((m) => m.to === OWNER).length;
  await box.locator('.upd-move-go').click();
  await page.locator('#step-up-code').waitFor();
  check('nothing asked before the step-up', !stack.kv.get('updreq:lic-hp'));
  await demo(page);
  await hp.screenshot({ path: SHOTS + 'upd-sched-iphone-reschedule.png' });
  await page.fill('#step-up-code', await lastCode(OWNER, mails0 + 1));
  await page.locator('#step-up-go').click();
  await hp.locator('.upd-plan-sending').waitFor({ timeout: 10_000 });
  const rec = JSON.parse(stack.kv.get('updreq:lic-hp') ?? 'null');
  check('stored as a reschedule to that moment (site time → unix)', rec?.kind === 'reschedule' && rec.reschedule_at === target && rec.version === '0.1.130', JSON.stringify(rec));
  check('the row says "Moving to …" and hides the buttons', (await hp.locator('.upd-plan-sending').textContent()) === `Moving to ${siteTime(target)}…` && await hp.locator('.upd-move').count() === 0);
  const st = JSON.parse(stack.kv.get('sitestatus:lic-hp')); st.received_at = Date.now() - 60_000; stack.kv.set('sitestatus:lic-hp', JSON.stringify(st));
  const hb = await phone.request.post(BASE + '/api/cloud/heartbeat', { headers: { authorization: 'Bearer ' + licenses[0].token, 'content-type': 'application/json' },
    data: { controller_id: CID.hp, site_name: 'HP', devices: [], software: STATUS['lic-hp'].software } });
  const cmd = verifyCmd((await hb.json()).command ?? '');
  check('the heartbeat reply: signed request.reschedule_at for HP\'s controller', cmd?.controller_id === CID.hp && cmd.request.reschedule_at === target && cmd.request.id === rec.id);

  console.log('\nCancel update (Lab has none; Acer is paused): an inline question');
  stack.kv.delete('updreq:lic-hp'); fresh();
  await page.reload(); await hydrated(page, '#view-software');
  await hp.locator('.upd-skip').click();
  check('"Skip 0.1.130?" inline, Keep it / Skip 0.1.130', /Skip 0\.1\.130\?/.test(await hp.locator('.upd-skip-box').innerText()) && await hp.locator('.upd-skip-box .upd-cancel').isVisible());
  await hp.locator('.upd-skip-box .upd-cancel').click();
  check('Keep it closes it, nothing asked', await hp.locator('.upd-skip-box').count() === 0 && !stack.kv.get('updreq:lic-hp'));

  console.log('\nthe window: in the Channel panel, this site or all sites');
  await hp.locator('.upd-chan').click();
  const win = hp.locator('.upd-window');
  check('days + From/to + Save window + Same window for all sites (3)', await win.isVisible() && (await win.locator('.upd-win-all').textContent()) === 'Same window for all sites (3)');
  check('panel open: no sideways scrolling', await noSideScroll(page));
  await win.getByRole('button', { name: 'Sat' }).click();
  await win.locator('.upd-win-start').fill('01:00');
  await win.locator('.upd-win-end').fill('03:00');
  await win.locator('.upd-win-all').click();
  await hp.locator('.upd-msg', { hasText: 'Sent to 3 sites' }).waitFor({ timeout: 10_000 }).catch(() => {});
  const desired = ['lic-hp', 'lic-acer', 'lic-lab'].map((id) => JSON.parse(stack.kv.get('upddes:' + id) ?? 'null')?.desired);
  check('one press (step-up still fresh): the same window on all 3 sites', desired.every((d) => d?.update_window_days === 'tue,wed,sat' && d.update_window_start === '01:00' && d.update_window_end === '03:00'), JSON.stringify(desired));
  await demo(page);
  await hp.screenshot({ path: SHOTS + 'upd-sched-iphone-window.png' });

  console.log('\nadmin of a shared site: sees it, changes nothing');
  fresh();
  const actx = await browser.newContext({ ...devices['iPhone 15'], viewport: { width: 390, height: 844 }, userAgent: IPHONE_UA, ignoreHTTPSErrors: true });
  await actx.addCookies([session(ADMIN)]);
  const ap = await actx.newPage();
  ap.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
  await ap.goto(BASE + '/account/updates');
  await hydrated(ap, '#view-software');
  const arow = ap.locator('.upd-row[data-site=lic-hp][data-component=controller]');
  check('the plan line, without Reschedule or Cancel update', /0\.1\.130 · Planned/.test(await arow.locator('.upd-plan-line').textContent()) && await arow.locator('.upd-move, .upd-skip').count() === 0);
  await arow.locator('.upd-chan').click();
  check('the window as text: "only the owner changes it"', /only the owner changes it/.test(await arow.locator('.upd-window').innerText()) && await arow.locator('.upd-win-save').count() === 0);
  const forced = await ap.evaluate(async () => (await fetch('/api/account/updates/schedule', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'skip', site_id: 'lic-hp', version: '0.1.130' }) })).status);
  check('…and the API refuses the admin (403)', forced === 403);
  await actx.close();

  check('no dialog (alert/confirm) anywhere', dialogs.length === 0, dialogs.join(' | '));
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
