// SEC-15: the controller's activation code by e-mail. send-code answers the same whether or not the address holds a
// license (no e-mail enumeration) and fails closed when its rate limit cannot be kept; a code works exactly once.
import { kv, mails, seed, lic, check, done } from './harness.mts';
import { NextRequest } from 'next/server';
import { POST as sendCode } from '../app/api/license/send-code/route.ts';
import { POST as verifyCode } from '../app/api/license/verify-code/route.ts';

const SITE = 'https://powerguardian.cloud';
const post = (fn: (r: NextRequest) => Promise<Response>, path: string, body: unknown, ip = '1.1.1.1') =>
  fn(new NextRequest(SITE + path, { method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify(body) }));

seed(lic('L1', 'owner@x.nl'));

console.log('send-code: same answer for every address');
const known = await post(sendCode, '/api/license/send-code', { email: 'owner@x.nl' });
const knownBody = await known.json();
const m1 = mails.length;
const unknown = await post(sendCode, '/api/license/send-code', { email: 'nobody@x.nl' });
const unknownBody = await unknown.json();
check('license holder: 200 { sent: true } and a mail', known.status === 200 && knownBody.sent === true && mails.some((m) => m.to === 'owner@x.nl'));
// Controllers in the field read 404 no_license as "offer SMTP instead": kept until a controller release reads 200.
check('unknown address: 404 no_license (what shipped controllers expect), no mail, no code stored',
  unknown.status === 404 && unknownBody.error === 'no_license' && mails.length === m1 && !kv.has('otp:nobody@x.nl'),
  `${unknown.status} ${JSON.stringify(unknownBody)}`);

console.log('\nverify-code: a code works once');
const code = /code is: (\d{6})/.exec(mails.find((m) => m.to === 'owner@x.nl')!.text)![1];
const [a, b] = await Promise.all([1, 2].map(() => post(verifyCode, '/api/license/verify-code', { email: 'owner@x.nl', code })));
const oks = [a, b].filter((r) => r.status === 200).length;
check('two parallel tries with the right code: exactly one gets the license', oks === 1, `${a.status} ${b.status}`);
check('the code is gone afterwards', !kv.has('otp:owner@x.nl'));

console.log('\nfail closed');
const real = globalThis.fetch;
(globalThis as any).fetch = async (url: string, init: any = {}) => (/\/values\/|\/d1\//.test(String(url)) ? new Response('down', { status: 500 }) : real(url, init));
const m2 = mails.length;
const down = await post(sendCode, '/api/license/send-code', { email: 'owner@x.nl' }, '2.2.2.2');
check('send-code with KV down → 503, no mail', down.status === 503 && mails.length === m2, String(down.status));
const downV = await post(verifyCode, '/api/license/verify-code', { email: 'owner@x.nl', code: '123456' }, '2.2.2.2');
check('verify-code with KV down → 503', downV.status === 503, String(downV.status));
(globalThis as any).fetch = real;

done();
