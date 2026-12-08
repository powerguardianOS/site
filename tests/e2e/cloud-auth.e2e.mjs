// CLOUD-AUTH in real browsers, against the local HTTPS stack (fake KV + Brevo, next dev on https://localhost:3100).
//   WebKit, iPhone at 390 px (Safari / Chrome on iPhone):
//     an owner with a site signs in by link and sets up the authenticator app → sets a password on the account page
//     (inline, behind the step-up) → signs in with password + app code (six boxes) → password + e-mail code ("Verify
//     with Email") → password + "Other methods" → Recovery codes → wrong password / unknown address get the same line →
//     "Forgot password?" sends the link. Layout: no sideways scrolling, 16 px fields, tap sizes, light and dark.
//   Chromium + a CDP virtual authenticator: "Use your passkey" on /login signs in (WebKit has no virtual authenticator).
// Demo data only; screenshots carry a DEMO label.
//   cd tests/e2e && npm install && PATH=~/dev/.tools/node/bin:$PATH node cloud-auth.e2e.mjs [shot-dir]
import { webkit, chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { startStack, check, result, hydrated, noSideScroll, BASE, IPHONE_UA } from './stack.mjs';
import { totp } from '../../scripts/cloud-dev.mjs';

const SHOTS = (process.argv[2] ?? new URL('./shots/', import.meta.url).pathname).replace(/\/?$/, '/'); mkdirSync(SHOTS, { recursive: true });
const OWNER = 'roymarijpma@example.test', PK = 'pat@example.test', PW = 'stroom-uitval-2026!';
const stack = await startStack();
const CTRL = 'c0ffee'.repeat(10) + 'c0ff';
const lic = { id: 'lic-owner', email: OWNER, plan: 'pro', site_id: 's', connector_limit: 5, expires_at: null, status: 'active', notes: '',
  created_at: new Date().toISOString(), token: 'tok-owner-' + 'a'.repeat(24), claimed_by: CTRL, claimed_hostname: 'nanopi-r3s', site_name: 'Beurs van Berlage' };
stack.kv.set('license:lic-owner', JSON.stringify(lic));
stack.kv.set('index:token:' + lic.token, 'lic-owner');
stack.kv.set('index:all', JSON.stringify(['lic-owner']));

const demo = (page) => page.evaluate(() => {
  const b = document.createElement('div');
  b.textContent = 'DEMO';
  b.style.cssText = 'position:fixed;top:calc(env(safe-area-inset-top) + 10px);right:10px;z-index:9999;padding:3px 9px;border-radius:6px;background:#f59e0b;color:#000;font:700 11px/1.4 system-ui;letter-spacing:.12em';
  document.body.appendChild(b);
  document.querySelectorAll('nextjs-portal').forEach((e) => e.remove());
});
const shot = async (page, name, full = false) => { await demo(page); await page.screenshot({ path: SHOTS + name, fullPage: full }); };
const lastMail = (to) => stack.mails.filter((m) => m.to === to).at(-1);
const codeIn = (m) => m.text.match(/\b(\d{6})\b/)[1];
const signOut = async (page) => { // SEC-15: sign-out is POST-only (same origin), like the account page's button
  await page.goto(BASE + '/'); // a Next page: the hand-built pages' CSP blocks fetch
  await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }));
  await page.goto(BASE + '/'); await page.waitForLoadState();
};
const fontPx = (loc) => loc.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
const tall = async (loc, min = 44) => { const b = await loc.boundingBox(); return !!b && b.height >= min; };

async function signInByLink(page, email, n, how = 'tap') {
  await page.goto(BASE + '/login');
  await hydrated(page);
  await page.fill('#signin-email', email);
  await page.locator('#signin-submit')[how]();
  await page.getByText('Check your inbox').waitFor();
  const tab = await page.context().newPage();
  await tab.goto(await stack.lastLink(email, n));
  await page.waitForURL((u) => new URL(u).pathname !== '/login', { timeout: 15000 });
  await page.waitForLoadState();
  await tab.close();
}
async function signInWithPassword(page, email, password) {
  await page.goto(BASE + '/login');
  await hydrated(page);
  await page.fill('#signin-email', email);
  await page.fill('#signin-password', password);
  await page.locator('#signin-submit').tap();
}
const boxes = (page) => page.waitForFunction(() => document.documentElement.classList.contains('js'));

const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: IPHONE_UA, ignoreHTTPSErrors: true, timezoneId: 'Europe/Amsterdam' };
const wk = await webkit.launch();
let key = '', codes = [];
try {
  const ctx = await wk.newContext({ ...phone, colorScheme: 'dark' });
  const page = await ctx.newPage();

  console.log('WebKit iPhone 390 px: /login');
  await page.goto(BASE + '/login');
  await hydrated(page);
  check('one main button "Sign in"; "Forgot password?" and "Use your passkey" are quiet links', (await page.locator('form button[type=submit]').count()) === 1
    && (await page.locator('#signin-submit').textContent()) === 'Sign in' && await page.locator('#forgot-password').isVisible() && await page.locator('#use-passkey').isVisible());
  check('e-mail then password, in that order, with password-manager hints', (await page.locator('#signin-email').getAttribute('autocomplete'))?.startsWith('username') === true
    && (await page.locator('#signin-password').getAttribute('autocomplete')) === 'current-password'
    && (await page.locator('#signin-email').boundingBox()).y < (await page.locator('#signin-password').boundingBox()).y);
  check('fields use 16 px text (no zoom on focus)', (await fontPx(page.locator('#signin-email'))) >= 16 && (await fontPx(page.locator('#signin-password'))) >= 16);
  check('Sign in, Forgot password? and Use your passkey are ≥ 44 px to tap', await tall(page.locator('#signin-submit')) && await tall(page.locator('#forgot-password')) && await tall(page.locator('#use-passkey')));
  check('no sideways scrolling at 390 px', await noSideScroll(page));
  check('no hostname anywhere as a name', !/localhost|nanopi|127\.0\.0\.1/.test(await page.locator('main').innerText()));
  await shot(page, 'login-390.png');
  const light = await wk.newContext({ ...phone, colorScheme: 'light' });
  const lp = await light.newPage();
  await lp.goto(BASE + '/login'); await hydrated(lp);
  check('light mode: /login still readable (the site shell is dark; fields declare color-scheme dark)', await noSideScroll(lp) && (await lp.locator('#signin-email').evaluate((el) => getComputedStyle(el).colorScheme)) === 'dark');
  await shot(lp, 'login-390-light.png');

  console.log('\nowner with a site: link → authenticator app → password on the account page');
  await signInByLink(page, OWNER, 1);
  check('the link leads to the two-step setup', new URL(page.url()).pathname === '/login/mfa');
  key = (await page.locator('#mfa-key').textContent()).replace(/\s/g, '');
  await boxes(page);
  await page.locator('#mfa-code').fill(totp(key, -1));
  await page.locator('#mfa-submit').tap();
  await page.locator('#mfa-codes').waitFor();
  codes = (await page.locator('#mfa-codes li').allTextContents()).map((s) => s.trim());
  await page.locator('#mfa-continue').tap();
  await page.waitForURL(/\/account$/);
  await page.goto(BASE + '/account/settings'); // the Account tab
  await hydrated(page, '#password-manage');
  check('account page: "Password: Not set · Set password"', (await page.locator('#password').innerText()).replace(/\s+/g, ' ').trim() === 'Password: Not set · Set password');
  await page.locator('#password-manage').tap();
  await page.locator('#password-set').tap();
  await page.locator('#password-new').fill(PW);
  check('new-password field: 16 px, autocomplete=new-password, Show toggle', (await fontPx(page.locator('#password-new'))) >= 16 && (await page.locator('#password-new').getAttribute('autocomplete')) === 'new-password' && await page.locator('#password-show').isVisible());
  await page.locator('#password').scrollIntoViewIfNeeded();
  await shot(page, 'account-password-390.png');
  await page.locator('#password-save').tap();
  await page.locator('#step-up-code').waitFor();
  check('saving asks the step-up inline first (two-step on: a code from the app)', (await page.locator('#step-up-text').innerText()).includes('to save your password'));
  await page.locator('#step-up-code').fill(totp(key, 0));
  await page.locator('#step-up-go').tap();
  await page.locator('#password-done').waitFor();
  check('saved right after the step-up: "Password: Set"', (await page.locator('#password-state').textContent()) === 'Set' && (await page.locator('#password-done').textContent()).includes('Password saved'));
  check('the owner got "A password was set" by mail', /password was set/i.test(lastMail(OWNER).subject));
  check('account page: no sideways scrolling', await noSideScroll(page));
  await shot(page, 'account-password-set-390.png');

  console.log('\npassword + authenticator code');
  await signOut(page);
  await signInWithPassword(page, OWNER, PW);
  await page.waitForURL(/\/login\/mfa$/);
  await boxes(page);
  check('two-step page: the app code in six boxes', (await page.locator('.otp-boxes span').count()) === 6 && await page.locator('.otp-boxes').isVisible());
  check('"Verify with Email (ro••••ma@example.test)" and "Other methods" under it', (await page.locator('#mfa-email').textContent()) === 'Verify with Email (ro••••ma@example.test)' && await page.locator('#mfa-other summary').isVisible());
  check('one main button (Verify), ≥ 44 px; no sideways scrolling', (await page.locator('button[type=submit]:not(.link):visible').count()) === 1 && await tall(page.locator('#mfa-submit')) && await noSideScroll(page));
  const bw = await page.locator('.otp-boxes span').first().boundingBox();
  check('the six boxes fit the phone (each ≥ 40 px wide)', !!bw && bw.width >= 40);
  await page.locator('#mfa-code').fill(totp(key, 1).slice(0, 3));
  check('typed digits show in the boxes', (await page.locator('.otp-boxes span').allTextContents()).join('') === totp(key, 1).slice(0, 3));
  await shot(page, 'two-step-390.png');
  const lp2 = await light.newPage();
  await lp2.context().addCookies((await ctx.cookies()).filter((c) => c.name === 'pg_signin'));
  await lp2.goto(BASE + '/login/mfa'); await boxes(lp2);
  check('light mode: the two-step page turns light', (await lp2.evaluate(() => getComputedStyle(document.body).backgroundColor)) !== 'rgb(6, 10, 20)');
  await shot(lp2, 'two-step-390-light.png');
  await page.locator('#mfa-code').fill(totp(key, 1));
  await page.locator('#mfa-submit').tap();
  await page.waitForURL(/\/account$/);
  check('password + app code → My sites', new URL(page.url()).pathname === '/account');

  console.log('\npassword + e-mail code');
  await signOut(page);
  await signInWithPassword(page, OWNER, PW);
  await page.waitForURL(/\/login\/mfa$/);
  const n = stack.mails.length;
  await page.locator('#mfa-email').tap();
  await page.locator('#mfa-email-code').waitFor();
  check('"Verify with Email" mails a code and shows six boxes for it', stack.mails.length === n + 1 && (await page.locator('#mfa-email-to').textContent()) === 'ro••••ma@example.test');
  await boxes(page);
  await page.locator('#mfa-email-code').fill(codeIn(lastMail(OWNER)));
  await page.locator('#mfa-email-submit').tap();
  await page.waitForURL(/\/account$/);
  check('password + e-mail code → My sites', new URL(page.url()).pathname === '/account');

  console.log('\npassword + Other methods → Recovery codes');
  await signOut(page);
  await signInWithPassword(page, OWNER, PW);
  await page.waitForURL(/\/login\/mfa$/);
  await page.locator('#mfa-other summary').tap();
  const items = await page.locator('#mfa-other [data-method]').evaluateAll((els) => els.map((e) => e.getAttribute('data-method')));
  check('"Other methods" opens inline: Recovery codes only (no passkey here; email stays the one "Verify with Email" link)', items.join() === 'recovery' && !(await page.locator('#mfa-other').innerText()).includes('Email'), items.join());
  check('each method row is ≥ 44 px to tap; no sideways scrolling', await tall(page.locator('#mfa-other [data-method]').first()) && await noSideScroll(page));
  await page.locator('#mfa-other').scrollIntoViewIfNeeded();
  await shot(page, 'two-step-other-methods-390.png');
  await page.locator('#mfa-other a[data-method="recovery"]').tap();
  await page.locator('#mfa-recovery').fill(codes[0]);
  await page.locator('#mfa-recovery-submit').tap();
  await page.locator('#mfa-left').waitFor();
  check('a recovery code signs in, 9 left', (await page.locator('#mfa-left').textContent()) === '9');

  console.log('\nwrong password, unknown address, Forgot password?');
  await signOut(page);
  await signInWithPassword(page, OWNER, 'not-the-password');
  await page.locator('#signin-error').waitFor();
  const wrong = await page.locator('#signin-error').textContent();
  await signInWithPassword(page, 'nobody@example.test', 'not-the-password');
  await page.locator('#signin-error').waitFor();
  check('wrong password and unknown address get the very same line', wrong === await page.locator('#signin-error').textContent() && wrong.startsWith('Wrong email or password'));
  check('…and the password field is emptied', (await page.locator('#signin-password').inputValue()) === '');
  const before = stack.mails.filter((m) => m.to === OWNER).length;
  await page.fill('#signin-email', OWNER);
  await page.locator('#forgot-password').tap();
  await page.getByText('Check your inbox').waitFor();
  check('"Forgot password?" sends the sign-in link and says where to set a new password', stack.mails.filter((m) => m.to === OWNER).length === before + 1 && await page.locator('#forgot-next').isVisible());
  await page.goto(BASE + '/login'); await hydrated(page);
  await page.locator('#forgot-password').tap();
  check('"Forgot password?" without an address asks for it inline', (await page.locator('#signin-error').textContent()).includes('Enter your email first'));
} catch (e) { check('webkit run: ' + (e?.message ?? e), false); }
finally { await wk.close(); }

console.log('\nChromium (virtual authenticator): "Use your passkey"');
const chrome = await chromium.launch();
try {
  const ctx = await chrome.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: false }); // no autofill pick while signing in by link
  await signInByLink(page, PK, 1, 'click');
  await cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: true });
  await page.goto(BASE + '/account/settings'); // the Account tab
  await hydrated(page, '#passkeys-manage');
  await page.locator('#passkeys-manage').click();
  await page.locator('#passkey-add').click();
  await page.locator('#step-up-code').waitFor();
  await page.locator('#step-up-code').fill(codeIn(lastMail(PK)));
  await page.locator('#step-up-go').click();
  await page.locator('#passkey-codes').waitFor();
  await page.locator('#passkey-codes-done').click();
  await signOut(page);
  const n = stack.mails.length;
  await cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: false }); // a person ignores the autofill list
  await page.goto(BASE + '/login');
  await hydrated(page);
  await cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: true });
  await page.locator('#use-passkey').click();
  await page.waitForURL(/\/account$/, { timeout: 15000 }).catch(() => {});
  check('"Use your passkey" → signed in at once (both steps), no mail', new URL(page.url()).pathname === '/account' && stack.mails.length === n);
  const act = JSON.parse(stack.kv.get('activity:' + PK) ?? '[]');
  check('the activity says "Signed in · Passkey"', act.some((e) => e.action === 'auth.signin' && e.detail === 'Passkey'));
} catch (e) { check('chromium run: ' + (e?.message ?? e), false); }
finally { await chrome.close(); stack.stop(); }

const { passed, failed } = result();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
