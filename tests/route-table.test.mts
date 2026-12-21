// SIZE-2: /api/account/<op> and /api/auth/passkey/<op> are served by one edge function each (Cloudflare Pages bundle
// under 25 MiB). Every old URL must reach the same handler with the same method, unknown paths are 404 and a wrong
// method is 405 with Allow. Run: npx tsx tests/route-table.test.mts
import { check, done } from './harness.mts';
import * as account from '../app/api/account/[...op]/route.ts';
import * as passkey from '../app/api/auth/passkey/[op]/route.ts';
import { NextRequest } from 'next/server';
import { ACCOUNT_ROUTES } from '../app/api/_routes/account-table.ts';
import { PASSKEY_ROUTES } from '../app/api/_routes/passkey-table.ts';

const SITE = 'https://powerguardian.cloud';
const H = { 'content-type': 'application/json', origin: SITE };

// [path segments, module of the handler that used to own the URL, methods it had]
const ACCOUNT: [string[], string, ('GET' | 'POST')[]][] = [
  [['delete'], 'account-delete', ['POST']],
  [['feedback'], 'account-feedback', ['GET', 'POST']],
  [['mfa'], 'account-mfa', ['GET', 'POST']],
  [['passkeys'], 'account-passkeys', ['GET', 'POST']],
  [['password'], 'account-password', ['GET', 'POST']],
  [['reconfirm'], 'account-reconfirm', ['POST']],
  [['reconfirm', 'verify'], 'account-reconfirm-verify', ['POST']],
  [['security'], 'account-security', ['GET', 'POST']],
  [['step-up'], 'account-step-up', ['POST']],
  [['updates'], 'account-updates', ['GET']],
  [['updates', 'install'], 'account-updates-install', ['POST']],
  [['updates', 'schedule'], 'account-updates-schedule', ['POST']],
  [['updates', 'settings'], 'account-updates-settings', ['POST']],
];

const req = (path: string, method: string) =>
  new NextRequest(SITE + path, { method, headers: H, ...(method === 'POST' ? { body: '{}' } : {}) });
const sig = async (r: Response) => `${r.status} ${r.headers.get('allow') ?? ''} ${await r.text()}`;

for (const [segs, mod, methods] of ACCOUNT) {
  const direct = await import(`../app/api/_routes/${mod}.ts`);
  const path = '/api/account/' + segs.join('/');
  const entry = ACCOUNT_ROUTES[segs.join('/')];
  check(`${path} maps to the handlers of ${mod}`, !!entry && entry.GET === direct.GET && entry.POST === direct.POST);
  for (const m of ['GET', 'POST'] as const) {
    const via = await account[m](req(path, m), { params: Promise.resolve({ op: segs }) });
    if (methods.includes(m)) {
      // No session: both must give the exact same answer (status and body).
      const want = await sig(await direct[m](req(path, m)));
      check(`${m} ${path} reaches ${mod}`, (await sig(via)) === want);
    } else {
      check(`${m} ${path} is 405 with Allow`, via.status === 405 && via.headers.get('allow') === methods.join(', '));
    }
  }
}

check('account table has exactly the old URLs', JSON.stringify(Object.keys(ACCOUNT_ROUTES).sort()) === JSON.stringify(ACCOUNT.map(([s]) => s.join('/')).sort()));
check('passkey table has exactly the old URLs', JSON.stringify(Object.keys(PASSKEY_ROUTES).sort()) === '["options","verify"]');

for (const op of ['options', 'verify']) {
  const direct = await import(`../app/api/_routes/passkey-${op}.ts`);
  const path = '/api/auth/passkey/' + op;
  check(`${path} maps to the handler of passkey-${op}`, PASSKEY_ROUTES[op]?.POST === direct.POST);
  const via = await passkey.POST(req(path, 'POST'), { params: Promise.resolve({ op }) });
  const want = await direct.POST(req(path, 'POST'));
  if (op === 'options') {
    // A fresh random challenge each time: compare the shape, not the bytes.
    const [a, b] = [await via.json(), await want.json()];
    check(`POST ${path} reaches passkey-${op}`, via.status === 200 && want.status === 200 && a.ok === true && !!a.publicKey?.challenge
      && JSON.stringify(Object.keys(a.publicKey).sort()) === JSON.stringify(Object.keys(b.publicKey).sort())
      && (via.headers.get('set-cookie') ?? '').split('=')[0] === (want.headers.get('set-cookie') ?? '').split('=')[0]);
  } else {
    check(`POST ${path} reaches passkey-${op}`, (await sig(via)) === (await sig(want)));
  }
}

const miss = async (segs: string[]) => (await account.POST(req('/api/account/x', 'POST'), { params: Promise.resolve({ op: segs }) })).status;
check('unknown account op is 404', (await miss(['nope'])) === 404);
check('extra segment is 404', (await miss(['mfa', 'x'])) === 404);
check('a decoded %2F inside one segment is 404', (await miss(['updates/install'])) === 404);
check('prototype keys are 404', (await miss(['constructor'])) === 404 && (await miss(['__proto__'])) === 404);
check('empty segment is 404', (await miss(['updates', ''])) === 404);
check('unknown passkey op is 404', (await passkey.POST(req('/api/auth/passkey/x', 'POST'), { params: Promise.resolve({ op: 'x' }) })).status === 404);

done();
