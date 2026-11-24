// Account tabs and Sign out, on a desktop (Chromium) and in a phone browser (WebKit iPhone, 390 px).
//   cd tests/e2e && npm install && PATH=~/dev/.tools/node/bin:$PATH node account-nav.e2e.mjs [shot-dir]
// Tabs: Sites (/account), Updates (/account/updates), Account (/account/settings) work from every tab, opened directly,
// with back/forward, and the current tab is marked; the old /account#account lands on the Account tab. Sign out is one
// calm secondary button (border + icon) in the account header, a POST (no link to prefetch), and the only one on the page.
import { webkit, chromium, devices } from 'playwright';
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { startStack, check, result, hydrated, noSideScroll, BASE, IPHONE_UA } from './stack.mjs';

const SHOTS = (process.argv[2] ?? new URL('./shots/', import.meta.url).pathname).replace(/\/?$/, '/'); mkdirSync(SHOTS, { recursive: true });
const EMAIL = 'nav@example.test';
const stack = await startStack();
const now = Date.now(), DAY = 86_400_000, iso = (ms) => new Date(ms).toISOString();
const L = (id, o) => ({ id, email: EMAIL, plan: 'pro', site_id: 'default-site', connector_limit: 5, expires_at: null, status: 'active', notes: '',
  created_at: iso(now - 40 * DAY), token: 'tok-' + id + '-' + 'n'.repeat(24), ...o });
const licenses = [L('lic-nav1', { plan: 'founder', connector_limit: 0, site_name: 'Head office', claimed_by: '6f'.repeat(32) }), L('lic-nav2', {})];
for (const l of licenses) { stack.kv.set('license:' + l.id, JSON.stringify(l)); stack.kv.set('index:token:' + l.token, l.id); }
stack.kv.set('index:all', JSON.stringify(licenses.map((l) => l.id)));
stack.kv.set('sitestatus:lic-nav1', JSON.stringify({ site_name: 'default-site', controller_version: '0.1.123', model: 'NanoPi R3S', devices: [], received_at: now }));
stack.kv.set('mfa:' + EMAIL, JSON.stringify({ v: 1, totp: 'demo', created_at: iso(now - 20 * DAY), last_step: 0, recovery: Array(10).fill('x'), recovery_created_at: iso(now - 20 * DAY) }));
const newSession = () => { const sid = randomBytes(32).toString('hex'); stack.kv.set('session:' + sid, JSON.stringify({ email: EMAIL, expires: now + DAY, mfa: true })); return sid; };
const cookie = (sid) => ({ name: 'pg_session', value: sid, domain: 'localhost', path: '/', httpOnly: true, secure: true, sameSite: 'Lax' });
const clean = (page) => page.evaluate(() => document.querySelectorAll('nextjs-portal').forEach((e) => e.remove())); // next dev's badge
const current = (page) => page.locator('#account-tabs a[aria-current=page]').textContent();
const path = (page) => new URL(page.url()).pathname + new URL(page.url()).hash;

async function run(name, browserType, ctxOpts, tapOrClick) {
  console.log(`\n== ${name}`);
  const browser = await browserType.launch();
  try {
    const ctx = await browser.newContext({ ...ctxOpts, ignoreHTTPSErrors: true, timezoneId: 'Europe/Amsterdam' });
    await ctx.addCookies([cookie(newSession())]);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    const prefetchedLogout = []; page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/auth/logout' && r.method() === 'GET') prefetchedLogout.push(r.url()); });
    const press = (sel) => page.locator(sel)[tapOrClick]();
    const tab = (label) => `#account-tabs a:has-text("${label}")`;
    const settled = (p, label) => page.waitForFunction(([p, label]) => location.pathname === p
      && document.querySelector('#account-tabs a[aria-current=page]')?.textContent === label, [p, label], { timeout: 15000 });

    console.log('tabs');
    await page.goto(BASE + '/account/updates');
    await hydrated(page, '#account-tabs a');
    check(`${name}: three tabs, Updates current`, (await page.locator('#account-tabs a').allTextContents()).join('|') === 'Sites|Updates|Account' && (await current(page)) === 'Updates');
    check(`${name}: the Account tab is a real address`, (await page.locator(tab('Account')).getAttribute('href')) === '/account/settings');
    await press(tab('Account'));
    await settled('/account/settings', 'Account');
    await page.locator('#two-step-manage').waitFor();
    check(`${name}: Updates → Account opens the Account tab, marked current`, path(page) === '/account/settings' && (await current(page)) === 'Account'
      && (await page.locator('h1').textContent()) === 'Account' && await page.locator('#password-manage').isVisible() && await page.locator('#passkeys-manage').isVisible() && await page.locator('#security-manage').isVisible());
    await press(tab('Sites'));
    await settled('/account', 'Sites');
    await page.locator('article.site-card').first().waitFor();
    check(`${name}: Account → Sites: My sites, without the account lines`, (await page.locator('h1').textContent()) === 'My sites' && await page.locator('#two-step-manage').count() === 0);
    await press(tab('Account'));
    await settled('/account/settings', 'Account');
    check(`${name}: Sites → Account`, (await current(page)) === 'Account' && await page.locator('#two-step-manage').isVisible());
    await page.goBack();
    await settled('/account', 'Sites');
    check(`${name}: back → Sites, marked current`, path(page) === '/account' && (await current(page)) === 'Sites');
    await page.goBack();
    await settled('/account/settings', 'Account');
    check(`${name}: back again → Account`, (await current(page)) === 'Account');
    await page.goForward();
    await settled('/account', 'Sites');
    check(`${name}: forward → Sites`, (await current(page)) === 'Sites');
    await page.goto(BASE + '/account/settings');
    await page.locator('#two-step-manage').waitFor();
    check(`${name}: /account/settings opened directly`, (await current(page)) === 'Account');
    await page.goto(BASE + '/account#account');
    await settled('/account/settings', 'Account');
    check(`${name}: the old /account#account lands on the Account tab`, path(page) === '/account/settings' && await page.locator('#two-step-manage').isVisible());
    await page.goto(BASE + '/account/updates');
    await hydrated(page, '#account-tabs a');
    await page.goto(BASE + '/account#account');
    await settled('/account/settings', 'Account');
    check(`${name}: …also right after the Updates tab`, (await current(page)) === 'Account');
    check(`${name}: no sideways scrolling on the Account tab`, await noSideScroll(page));
    await clean(page);
    await page.screenshot({ path: SHOTS + `account-tab-${name}.png`, fullPage: true });

    check(`${name}: no page errors on the tabs`, errors.length === 0, errors.join(' | ')); // (leaving the page cancels its fetches; WebKit reports those)
    console.log('open a site');
    await page.goto(BASE + '/account');
    await hydrated(page, 'button.open-console');
    const navs = []; page.on('framenavigated', (f) => { if (f === page.mainFrame()) navs.push(f.url()); });
    let popups = 0; ctx.on('page', () => popups++);
    await page.route('**/api/account/relay-session', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ console_url: BASE + '/demo-console/head-office' }) }));
    await page.route('**/demo-console/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>Head office</title><h1>Head office console</h1>' }));
    await page.locator('article.site-card', { has: page.locator('.site-name', { hasText: 'Head office' }) }).locator('button.open-console').dispatchEvent('click');
    await page.waitForURL(/demo-console/, { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(500);
    check(`${name}: Open goes to the console in this same tab`, page.url().endsWith('/demo-console/head-office'), page.url());
    check(`${name}: no new tab, no about:blank`, popups === 0 && ctx.pages().length === 1 && !navs.some((u) => u.startsWith('about:')), JSON.stringify({ popups, pages: ctx.pages().length, navs }));
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.goBack();
    await page.locator('.open-affordance').first().waitFor();
    check(`${name}: back from the console: the tile says "Open ↗" again`, await page.waitForFunction(() => document.querySelector('.open-affordance')?.textContent === 'Open ↗', null, { timeout: 5000 }).then(() => true, () => false));

    console.log('sign out');
    await page.goto(BASE + '/account');
    await hydrated(page, '#account-tabs a');
    const so = page.locator('#sign-out');
    check(`${name}: one Sign out on the page, a button (no link)`, await page.getByText('Sign out', { exact: true }).count() === 1 && await so.evaluate((b) => b.tagName === 'BUTTON' && b.type === 'submit')
      && await page.locator('a[href*="/api/auth/logout"]').count() === 0);
    const look = await so.evaluate((b) => { const cs = getComputedStyle(b); const r = b.getBoundingClientRect(); return { border: parseFloat(cs.borderTopWidth), radius: parseFloat(cs.borderTopLeftRadius), h: r.height, right: r.right, vw: innerWidth, icon: !!b.querySelector('svg'), size: parseFloat(cs.fontSize) }; });
    check(`${name}: secondary look: border, rounded, an icon, readable text`, look.border >= 1 && look.radius >= 6 && look.icon && look.size >= 14, JSON.stringify(look));
    check(`${name}: big enough to tap, inside the screen`, look.h >= (name === 'iphone' ? 44 : 36) && look.right <= look.vw, JSON.stringify(look));
    check(`${name}: the e-mail address stays on the same line`, await page.evaluate(() => {
      const a = document.getElementById('account-email').getBoundingClientRect(), b = document.getElementById('sign-out').getBoundingClientRect();
      return a.top < b.bottom && b.top < a.bottom && a.right <= b.left; }));
    check(`${name}: no sideways scrolling with the button`, await noSideScroll(page));
    const menuSignOut = await page.locator('#mobile-nav-menu, header').getByText('Sign out').count();
    check(`${name}: the site menu has no second Sign out`, menuSignOut === 0);
    await clean(page);
    await page.locator('#sign-out').scrollIntoViewIfNeeded();
    await page.screenshot({ path: SHOTS + `signout-${name}.png`, clip: { x: 0, y: 0, width: look.vw, height: Math.min(520, (await page.viewportSize()).height) } });
    await so.hover().catch(() => {});
    await press('#sign-out');
    await page.waitForURL((u) => new URL(u).pathname === '/');
    await page.goto(BASE + '/account');
    check(`${name}: signed out: /account goes to /login`, new URL(page.url()).pathname === '/login');
    check(`${name}: the sign-out link was never fetched with GET (no prefetch)`, prefetchedLogout.length === 0, prefetchedLogout.join(' '));
  } catch (e) {
    check(`${name}: no exception`, false, String(e?.message ?? e).split('\n')[0]);
    for (const [i, pg] of browser.contexts().flatMap((c) => c.pages()).entries()) {
      await pg.screenshot({ path: SHOTS + `fail-account-nav-${name}-${i}.png`, fullPage: true }).catch(() => {});
      console.log('page', i, pg.url());
    }
  } finally { await browser.close(); }
}

try {
  // Sign out from another site must not work (a form POST from elsewhere): the button is same-origin only.
  const sid = newSession();
  const forged = await import('node:https').then(({ request }) => new Promise((ok) => {
    const q = request(BASE + '/api/auth/logout', { method: 'POST', rejectUnauthorized: false, headers: { origin: 'https://evil.example', cookie: 'pg_session=' + sid } }, (res) => { res.resume(); ok(res.statusCode); });
    q.on('error', () => ok(0)); q.end();
  }));
  check('POST sign-out from another origin: refused (403), the session stays', forged === 403 && stack.kv.get('session:' + sid) !== undefined);

  await run('desktop', chromium, { viewport: { width: 1280, height: 900 } }, 'click');
  await run('iphone', webkit, { ...devices['iPhone 15'], viewport: { width: 390, height: 844 }, userAgent: IPHONE_UA }, 'tap');
} finally {
  stack.stop();
}
const { passed, failed } = result();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
