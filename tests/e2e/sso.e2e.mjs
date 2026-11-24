// SSO-UI: the "Sign in to <site>" page of PowerGuardian Cloud (app/sso/authorize) on an iPhone (WebKit).
//   cd tests/e2e && npm install && PATH=~/.nvm/versions/node/v24.11.1/bin:$PATH node sso.e2e.mjs
// Cloudflare Email Obfuscation is emulated: an HTML page WITHOUT Cache-Control: no-transform gets the owner's address
// rewritten to "[email protected]" wherever it sits whole in a text node, like the live zone does. The page must show the address as plain text, name
// the site (never a host name) and show where the browser goes back to: the site's console host, or the LAN address.
// SSO_SHOTS=<dir> and SHOT_TAG=<before|after> choose where the screenshots go.
import { webkit, devices } from 'playwright';
import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { startStack, check, result, hydrated, noSideScroll, BASE, IPHONE_UA } from './stack.mjs';
import { totp } from '../../scripts/cloud-dev.mjs';

const SHOTS = (process.env.SSO_SHOTS || new URL('./shots/', import.meta.url).pathname).replace(/\/?$/, '/'); mkdirSync(SHOTS, { recursive: true });
const TAG = process.env.SHOT_TAG || 'after';
const OWNER = 'owner@example.test';
const CTRL = 'c0ffee'.repeat(10) + 'c0ff', NONCE = 'ab'.repeat(24);
const LAN_RET = 'https://192.168.10.200/api/auth/sso/callback';
const LABEL = createHash('sha256').update('lic-owner').digest('hex').slice(0, 16);
const CONSOLE_HOST = `${LABEL}-console.powerguardian.cloud`;
const CONSOLE_RET = `https://${CONSOLE_HOST}/api/auth/sso/callback`;

const stack = await startStack();
const lic = { id: 'lic-owner', email: OWNER, plan: 'pro', site_id: 's', connector_limit: 5, expires_at: null, status: 'active', notes: '',
  created_at: new Date().toISOString(), token: 'tok-owner-' + 'a'.repeat(24), claimed_by: CTRL, claimed_hostname: 'nanopi-r3s', site_name: 'Acer' };
stack.kv.set('license:lic-owner', JSON.stringify(lic));
stack.kv.set('index:token:' + lic.token, 'lic-owner');
stack.kv.set('index:all', JSON.stringify(['lic-owner']));

const browser = await webkit.launch();
const phone = { ...devices['iPhone 15'], userAgent: IPHONE_UA, ignoreHTTPSErrors: true, colorScheme: 'dark' }; // Roy's phone

// Cloudflare Email Obfuscation, as the live zone does it to an HTML page that does not say no-transform.
const headersOf = new Map();
async function cloudflare(page) {
  await page.route(BASE + '/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!route.request().isNavigationRequest() || route.request().method() !== 'GET' || !['/sso/authorize', '/account/settings'].includes(path)) return route.fallback();
    const r = await route.fetch();
    const cc = r.headers()['cache-control'] ?? '';
    headersOf.set(path, cc);
    if (!/text\/html/.test(r.headers()['content-type'] ?? '') || /no-transform/.test(cc)) return route.fulfill({ response: r });
    const body = (await r.text()).replace(/>([^<]*?)owner@example\.test/g,
      '>$1<a href="/cdn-cgi/l/email-protection" class="__cf_email__" data-cfemail="00">[email&#160;protected]</a>');
    return route.fulfill({ response: r, body });
  });
}

const box = (loc) => loc.boundingBox({ timeout: 3000 }).catch(() => null).then((b) => b ?? { width: 0, height: 0 });
const underline = (loc) => loc.evaluate((el) => getComputedStyle(el).textDecorationLine, null, { timeout: 3000 });

try {
  const ctx = await browser.newContext(phone);
  const page = await ctx.newPage();
  await cloudflare(page);

  console.log('owner signs in (link + two-step setup)');
  await page.goto(BASE + '/login');
  await hydrated(page);
  await page.fill('input[type=email]', OWNER);
  await page.locator('#signin-submit').tap();
  await page.getByText('Check your inbox').waitFor();
  const tab = await ctx.newPage();
  await tab.goto(await stack.lastLink(OWNER, 1));
  await page.waitForURL((u) => new URL(u).pathname === '/login/mfa', { timeout: 10000 });
  await tab.close();
  const key = (await page.locator('#mfa-key').textContent()).replace(/\s/g, '');
  await page.locator('#mfa-code').fill(totp(key));
  await page.locator('#mfa-submit').tap();
  await page.locator('#mfa-continue').tap();
  await page.waitForURL(/\/account$/);

  console.log('\nthe sign-in page, LAN flow (https://192.168.10.200)');
  await page.goto(`${BASE}/sso/authorize?` + new URLSearchParams({ controller: CTRL, nonce: NONCE, return: LAN_RET }));
  check('Cache-Control says no-transform (Cloudflare leaves the address alone)', /no-transform/.test(headersOf.get('/sso/authorize') ?? ''), headersOf.get('/sso/authorize'));
  check('title: "Sign in to Acer"', (await page.locator('h1').textContent()) === 'Sign in to Acer');
  check('the account line shows the address as plain text, no link', (await page.locator('#sso-account').textContent().catch(() => '')) === OWNER && (await page.locator('#sso-account a').count()) === 0);
  check('nowhere "[email protected]"', !(await page.locator('body').innerText()).includes('[email'));
  check('the logo sits in its green square', await page.locator('.mark svg').isVisible().catch(() => false));
  check('destination: "Returns to Acer\'s controller", the LAN address under it in mono', (await page.locator('#sso-dest').textContent().catch(() => '')).startsWith("Returns to Acer's controller") && (await page.locator('#sso-host').textContent().catch(() => '')) === '192.168.10.200'
    && /mono|Menlo/i.test(await page.locator('#sso-host').evaluate((el) => getComputedStyle(el).fontFamily).catch(() => '')));
  check('the host is not bold inside a sentence', (await page.locator('b #sso-host, #sso-host b').count()) === 0 && (await page.locator('#sso-host').evaluate((el) => el.tagName).catch(() => '')) !== 'B');
  const cont = page.locator('#sso-continue'), cancel = page.locator('#sso-cancel'), local = page.locator('#sso-local');
  check('Continue: full-width green button, 44px or more', (await box(cont)).height >= 44 && (await box(cont)).width >= 280 && (await cont.evaluate((el) => getComputedStyle(el).backgroundColor)) === 'rgb(0, 198, 111)');
  check('Cancel: a secondary button, 44px, no browser underline', (await box(cancel)).height >= 44 && (await underline(cancel).catch(() => 'x')) === 'none');
  check('"Sign in on the controller instead": small, muted, 44px tap target, no underline', (await box(local)).height >= 44 && (await underline(local).catch(() => 'x')) === 'none' && await local.getAttribute('href', { timeout: 3000 }).catch(() => '') === 'https://192.168.10.200/?sso=cancel');
  check('no sideways scrolling', await noSideScroll(page));
  await page.screenshot({ path: SHOTS + `sso-lan-${TAG}.png`, fullPage: true });

  console.log('\nthe sign-in page, through the relay (the site\'s own console host)');
  await page.goto(`${BASE}/sso/authorize?` + new URLSearchParams({ controller: CTRL, nonce: NONCE, return: CONSOLE_RET }));
  check('destination: "Returns to Acer\'s console", the console host under it', (await page.locator('#sso-dest').textContent().catch(() => '')).startsWith("Returns to Acer's console") && (await page.locator('#sso-host').textContent().catch(() => '')) === CONSOLE_HOST);
  check('no sideways scrolling with the long host', await noSideScroll(page));
  await page.screenshot({ path: SHOTS + `sso-console-${TAG}.png`, fullPage: true });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.screenshot({ path: SHOTS + `sso-console-${TAG}-light.png`, fullPage: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  let landed = '';
  await page.route(`https://${CONSOLE_HOST}/**`, (route) => { landed = route.request().url(); route.fulfill({ status: 200, contentType: 'text/html', body: '<p>console</p>' }); });
  await cont.tap();
  for (let i = 0; i < 50 && !landed; i++) await page.waitForTimeout(100);
  check('Continue goes back to that console with a statement (the form may go there)', landed.startsWith(CONSOLE_RET + '?assertion=pgsso1.'), landed ? '' : (await page.locator('body').innerText()).slice(0, 200));

  console.log('\naccount pages show the address as plain text too');
  await page.goto(BASE + '/account/settings');
  // a React page's own Cache-Control wins on Cloudflare Pages, so these split the address instead (app/components/PlainEmail.tsx)
  check('/account/settings: the account line is the address (copies as the address), not "[email protected]"', (await page.locator('#account-email').textContent()) === OWNER && !(await page.locator('body').innerText()).includes('[email'));
  await page.screenshot({ path: SHOTS + `account-settings-${TAG}.png` });
} catch (e) {
  check('no exception', false, String(e?.message ?? e).split('\n')[0]);
  for (const [i, pg] of browser.contexts().flatMap((c) => c.pages()).entries()) {
    await pg.screenshot({ path: SHOTS + `fail-sso-${i}.png`, fullPage: true }).catch(() => {});
    console.log('page', i, pg.url(), (await pg.locator('body').innerText().catch(() => '')).slice(0, 400).replace(/\n+/g, ' | '));
  }
  console.log(stack.log.text.split('\n').filter((l) => /error|warn/i.test(l)).slice(-15).join('\n'));
} finally {
  await browser.close();
  stack.stop();
}
const { passed, failed } = result();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
