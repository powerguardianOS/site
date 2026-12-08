// SEC-15: every dynamic response carries the security headers (middleware.ts); the hand-built pages keep their own
// CSP and Referrer-Policy (never a second, conflicting one); public/_headers carries the same set for static files.
import { check, done } from './harness.mts';
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { middleware, BASE_CSP } from '../middleware.ts';

const mw = (u: string, cookie = '') => middleware(new NextRequest(u, { headers: { host: new URL(u).host, ...(cookie ? { cookie } : {}) } }));
const COMMON = {
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};
const hasCommon = (r: Response) => Object.entries(COMMON).every(([k, v]) => r.headers.get(k) === v);

console.log('dynamic pages and API');
for (const u of ['https://powerguardian.cloud/', 'https://powerguardian.cloud/pricing', 'https://powerguardian.cloud/api/license/send-code', 'https://powerguardian.cloud/account/security']) {
  const r = mw(u, 'pg_session=x');
  check(`${new URL(u).pathname}: HSTS, XFO, nosniff, Permissions-Policy`, hasCommon(r));
  check(`${new URL(u).pathname}: CSP with frame-ancestors 'none' + Referrer-Policy`, r.headers.get('content-security-policy') === BASE_CSP
    && BASE_CSP.includes("frame-ancestors 'none'") && BASE_CSP.includes("object-src 'none'") && BASE_CSP.includes("base-uri 'self'") && BASE_CSP.includes("form-action 'self'")
    && r.headers.get('referrer-policy') === 'strict-origin-when-cross-origin');
}
check('the /account redirect to /login carries them too', hasCommon(mw('https://powerguardian.cloud/account')) && !!mw('https://powerguardian.cloud/account').headers.get('content-security-policy'));
check('the www → apex redirect carries them too', hasCommon(mw('https://www.powerguardian.cloud/x')));

console.log('\nhand-built pages keep their own policy');
for (const p of ['/api/auth/verify', '/api/auth/logout', '/login/mfa', '/sso/authorize', '/console/open', '/console/reopen']) {
  const r = mw('https://powerguardian.cloud' + p);
  check(`${p}: common headers, no second CSP or Referrer-Policy`, hasCommon(r) && !r.headers.get('content-security-policy') && !r.headers.get('referrer-policy'));
}
check('/login itself (a Next page) gets the base CSP', mw('https://powerguardian.cloud/login').headers.get('content-security-policy') === BASE_CSP);

console.log('\nstatic files (public/_headers)');
const hdr = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
check('_headers covers /* with the same values', /^\/\*$/m.test(hdr)
  && Object.entries(COMMON).every(([k, v]) => hdr.toLowerCase().includes(`${k}: ${v.toLowerCase()}`))
  && hdr.includes(`Content-Security-Policy: ${BASE_CSP}`) && hdr.includes('Referrer-Policy: strict-origin-when-cross-origin'));

done();
