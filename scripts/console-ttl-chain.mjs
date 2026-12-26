// CONSOLE-TTL, end to end on loopback only: PG Cloud (next dev + fake KV/Brevo), the relay in workerd (wrangler dev, temp copy)
// and one REAL controller (pge2e build). A console in use is renewed, a signed-out or revoked one stops, and requests cut
// off by a reload while the site is being asked never leave the others hanging. Nothing live is touched.
//   env CTL_DIR, RELAY_DIR (worktrees), RELAY_MODULES (a relay worktree with node_modules)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { createHash, createPrivateKey } from 'node:crypto';
import { startDev, finishTwoStep, SITE, ORIGIN, ADMIN, MINT, H, RELAY_PORT } from './cloud-dev.mjs';

const { CTL_DIR, RELAY_DIR } = process.env, MODULES = process.env.RELAY_MODULES ?? RELAY_DIR;
if (!CTL_DIR || !RELAY_DIR) { console.error('set CTL_DIR and RELAY_DIR'); process.exit(2); }
const SUFFIX = `-console.localhost:${RELAY_PORT}`, RELAY = `http://${H}:${RELAY_PORT}`, CTL_PORT = 19291, CUSTOMER = 'customer@example.test';
const work = mkdtempSync(path.join(tmpdir(), 'pg-ttl-e2e-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, step = 500) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn().catch(() => null); if (v) return v; await sleep(step); } return null; };
let pass = 0, fail = 0, relayLog = '', ctlLog = '', dev; const procs = [];
const ok = (label, cond, extra = '') => { console.log(`${cond ? '  ok  ' : ' FAIL '} ${label}${extra && !cond ? '  -> ' + extra : ''}`); cond ? pass++ : fail++; return cond; };
const cleanup = () => { for (const p of procs) { try { p.kill('SIGTERM'); } catch {} } dev?.stop(); };
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { cleanup(); process.exit(1); });
const j = async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) });

let host; // the console host of the site, sent as a Host header
// cutAfter: the browser drops the request after that many ms (a reload)
function ask(p, cookie, { headers = {}, cutAfter } = {}) {
  return new Promise((resolve) => {
    const t = Date.now(), end = (v) => resolve({ ms: Date.now() - t, ...v });
    const req = http.request({ host: H, port: RELAY_PORT, path: p, agent: false, headers: { Host: host, 'x-requested-with': 'XMLHttpRequest', ...(cookie ? { cookie } : {}), ...headers } }, (res) => {
      let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => end({ status: res.statusCode, headers: res.headers, body })); res.on('error', () => end({ cut: true }));
    });
    req.on('error', (e) => end({ cut: true, why: e.message })); req.setTimeout(20000, () => { req.destroy(); });
    if (cutAfter != null) setTimeout(() => req.destroy(), cutAfter);
    req.end();
  });
}
const relayCookieOf = (r) => (r.headers?.['set-cookie'] ?? []).find((c) => c.startsWith('pg_relay='));
const claimsOf = (c) => { for (const part of c.split(';')[0].slice('pg_relay='.length).split('.')) { try { const o = JSON.parse(Buffer.from(part, 'base64url').toString()); if (o.jti) return o; } catch {} } return null; };

try {
  dev = await startDev({ leaseKey: createPrivateKey(readFileSync(CTL_DIR + '/controller/testdata/e2e-signing/lease.testkey.pem')) });
  const sitePost = (p, body, headers = {}, method = 'POST') => fetch(SITE + p, { method, redirect: 'manual', headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers }, body: JSON.stringify(body) }).then(j);
  const mailTo = (to, n) => until(async () => { const m = dev.mails.filter((x) => x.to === to); return m.length >= n ? m.at(-1) : null; }, 8000, 100);
  const keys = {}; // a second sign-in needs the authenticator key of the first, and a code that was not used yet
  const signIn = async (email) => {
    if (keys[email]) await sleep(31_000);
    const n = dev.mails.filter((x) => x.to === email).length;
    await sitePost('/api/auth/magic', { email });
    const link = (await mailTo(email, n + 1))?.text.match(/https?:\/\/\S+\/api\/auth\/verify\?token=\w+/)?.[0];
    const v = await fetch(SITE + '/api/auth/verify', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN }, body: new URLSearchParams({ token: new URL(link).searchParams.get('token') }).toString() });
    const done = await finishTwoStep(v, ORIGIN, SITE, keys[email] ?? ''); keys[email] = done.key;
    return done.cookie;
  };

  // test only: no live routes, no rate limit, and the renewal window opens 2 s after the start instead of after 5 min
  const rdir = path.join(work, 'relay'); cpSync(RELAY_DIR + '/src', rdir + '/src', { recursive: true }); symlinkSync(MODULES + '/node_modules', rdir + '/node_modules');
  writeFileSync(rdir + '/wrangler.toml', readFileSync(RELAY_DIR + '/wrangler.toml', 'utf8').replace(/\[\[routes\]\][^[]*/g, '').replace(/\[\[unsafe\.bindings\]\][\s\S]*$/, ''));
  const wf = rdir + '/src/worker.js', src = readFileSync(wf, 'utf8');
  const fast = src.replace('RENEW_BELOW_S = 300', 'RENEW_BELOW_S = 598').replace('RENEW_REUSE_MS = 20 * 1000', 'RENEW_REUSE_MS = 1000');
  if (!ok('the test copy has the short times', fast.includes('RENEW_BELOW_S = 598') && fast.includes('RENEW_REUSE_MS = 1000'))) throw new Error('relay constants changed');
  writeFileSync(wf, fast);
  const relay = spawn(MODULES + '/node_modules/.bin/wrangler', ['dev', '--local', '--ip', H, '--port', String(RELAY_PORT), '--var', `CLOUD_BASE:${SITE}`, '--var', `MINT_SECRET:${MINT}`, '--var', `CONSOLE_HOST_SUFFIX:${SUFFIX}`, '--var', 'RELAY_DEV_GLOBAL_DO:1'], { cwd: rdir, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  relay.stdout.on('data', (d) => (relayLog += d)); relay.stderr.on('data', (d) => (relayLog += d)); procs.push(relay);
  const bin = path.join(work, 'pg-controller');
  execFileSync('go', ['build', '-tags', 'pge2e', '-o', bin, '.'], { cwd: CTL_DIR + '/controller', stdio: 'inherit' });
  ok('relay up', (await until(async () => (await fetch(`${RELAY}/status/x`, { headers: { Authorization: 'Bearer ' + 'a'.repeat(32) } })).status === 401, 120000, 1000)) === true, relayLog.slice(-400));

  const admin = await signIn(ADMIN);
  const licId = (await sitePost('/api/admin/licenses', { email: CUSTOMER, plan: 'pro', connector_limit: 5, expires_at: new Date(Date.now() + 365 * 864e5).toISOString(), site_name: 'TTL' }, { cookie: admin })).license?.id;
  host = createHash('sha256').update(licId).digest('hex').slice(0, 16) + SUFFIX;
  const ctl = spawn(bin, ['-addr', `${H}:${CTL_PORT}`, '-db', path.join(work, 'pg.db')], { cwd: work, env: { ...process.env, PG_CLOUD_URL: SITE, PG_RELAY_URL: `ws://${H}:${RELAY_PORT}`, PG_LEASE_PUBKEY: dev.rawPub, PG_E2E_NO_DISCOVERY: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  ctl.stdout.on('data', (d) => (ctlLog += d)); ctl.stderr.on('data', (d) => (ctlLog += d)); procs.push(ctl);
  const C = `http://${H}:${CTL_PORT}`;
  await until(async () => (await fetch(C + '/api/auth/me')).status > 0, 30000);
  const cpost = (p, body, cookie) => fetch(C + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  await cpost('/api/setup/admin', { username: 'owner', email: 'owner@example.test', password: 'Correct-horse-1', password2: 'Correct-horse-1' });
  const ck = ((await cpost('/api/auth/login', { username: 'owner', password: 'Correct-horse-1' })).headers.get('set-cookie') ?? '').split(';')[0];
  await cpost('/api/license/link-email', { email: CUSTOMER }, ck);
  const code = (await mailTo(CUSTOMER, 1))?.text.match(/code is: (\d{6})/)?.[1];
  await cpost('/api/license/confirm-email', { code }, ck);
  const cl = await j(await cpost('/api/license/claim', { license_id: licId }, ck));
  await cpost('/api/wizard/complete', {}, ck);
  if (!ok('controller linked and its tunnel is up', cl.status === 'linked' && !!(await until(async () => /cloud relay: connected/.test(ctlLog), 60000)), ctlLog.slice(-400))) throw new Error('setup');

  // open the console the way the portal does
  const open = async (cookie) => {
    const rs = await sitePost('/api/account/relay-session', { license_id: licId }, { cookie });
    const r = await ask(new URL(rs.console_url).pathname, '');
    return relayCookieOf(r);
  };
  const API = '/api/bootstrap', pair = (c) => c.split(';')[0], FILE = '/app.css'; // a file: the controller rate-limits its API, and this burst is not about that

  console.log('1. a console in use goes on');
  const cust = await signIn(CUSTOMER);
  const c0 = await open(cust), k0 = claimsOf(c0);
  ok('the token carries the session hash and the start', /^[0-9a-f]{64}$/.test(k0?.sess ?? '') && k0.start > 0, JSON.stringify(k0));
  ok('the session hash is not the session cookie itself', !cust.includes(k0.sess));
  const r1 = await ask(API, pair(c0));
  ok('a fresh token: answered by the controller, not renewed yet', r1.status !== undefined && r1.status < 500 && !relayCookieOf(r1), `${r1.status} ${r1.body?.slice(0, 120)}`);
  await sleep(3500);
  const r2 = await ask(API, pair(c0)), c1 = relayCookieOf(r2), k1 = c1 && claimsOf(c1);
  ok('later in the token: renewed along with the normal answer', r2.status === r1.status && !!k1, `${r2.status}`);
  ok('…a later end, the same jti, session and start', k1?.exp > k0.exp && k1.jti === k0.jti && k1.sess === k0.sess && k1.start === k0.start, JSON.stringify(k1));
  ok('…the new cookie works', (await ask(API, pair(c1))).status === r1.status);
  const page = await ask('/', pair(c1), { headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
  ok('…and the page itself loads', page.status === 200 && /<html|<!doctype/i.test(page.body), String(page.status));

  console.log('2. reloads while the site is being asked (cut-off requests)');
  // Note: local workerd also passes this with a pending ask shared between requests; that rule is guarded in renew.test.mjs.
  let cur = c1, slow = 0, bad = 0, renewed = 0, cut = 0;
  for (let round = 0; round < 12; round++) {
    await sleep(2600); // past the reuse time and into the renewal window again
    const first = Array.from({ length: 6 }, (_, i) => ask(FILE, pair(cur), { cutAfter: 1 + round * 4 + i }));
    await sleep(2);
    const rest = await Promise.all(Array.from({ length: 10 }, () => ask(FILE, pair(cur))));
    cut += (await Promise.all(first)).filter((r) => r.cut).length;
    for (const r of rest) { if (r.ms > 6000) slow++; if (r.status !== 200) bad++; const c = relayCookieOf(r); if (c) { renewed++; cur = c; } }
  }
  ok('requests really were cut off', cut > 20, String(cut));
  ok('no other request ever hangs', slow === 0, `${slow} slow`);
  ok('every other request is answered normally', bad === 0, `${bad} bad`);
  ok('and the console was renewed on the way', renewed > 0, String(renewed));

  console.log('3. signing out of PG Cloud ends the console');
  const cust2 = await signIn(CUSTOMER), d0 = await open(cust2); // a second browser
  const out = await fetch(SITE + '/api/auth/logout', { method: 'POST', redirect: 'manual', headers: { cookie: cust, origin: ORIGIN } });
  ok('signed out', out.status === 303, String(out.status));
  await sleep(2600);
  const r3 = await ask(API, pair(cur));
  ok('the next request: 401 console_session_expired, not the controller', r3.status === 401 && /console_session_expired/.test(r3.body), `${r3.status} ${r3.body?.slice(0, 120)}`);
  ok('…and the cookie is cleared', /pg_relay=;.*Max-Age=0/.test(relayCookieOf(r3) ?? ''), String(relayCookieOf(r3)));
  const r4 = await ask(API, pair(d0));
  ok('the other browser, still signed in, goes on and is renewed', r4.status === r1.status && !!relayCookieOf(r4), `${r4.status}`);

  console.log('4. an ended licence ends the console');
  await sitePost(`/api/admin/licenses/${licId}`, { status: 'revoked' }, { cookie: admin }, 'PATCH');
  await sleep(2600);
  const r5 = await ask(API, pair(relayCookieOf(r4) ?? d0));
  ok('401 console_session_expired', r5.status === 401 && /console_session_expired/.test(r5.body), `${r5.status} ${r5.body?.slice(0, 120)}`);
  ok('the relay reported no runtime error', !/Uncaught|hung|cross-request|different request/i.test(relayLog), relayLog.match(/.*(Uncaught|hung|cross-request|different request).*/i)?.[0]);
} catch (e) { console.log(' FAIL  script error', e); fail++; } finally {
  cleanup();
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log('--- relay log tail ---\n' + relayLog.slice(-2000) + '\n--- controller ---\n' + ctlLog.slice(-800));
  setTimeout(() => process.exit(fail ? 1 : 0), 500);
}
