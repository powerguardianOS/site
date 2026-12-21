// Admin notices: a mail to ADMIN_EMAIL for every NEW tester sign-up and every NEW feedback item, never for a repeat.
// Visitor text is escaped and never in the subject (only the validated address), at most 30 per hour, and a missing
// ADMIN_EMAIL or a failed send never fails the sign-up or the feedback.
// Run: npx tsx tests/admin-notify.test.mts      (KV_BACKEND=d1: the same against D1)
import { kv, mails, seed, lic, check, done } from './harness.mts';
import { createSession } from '../app/lib/session.ts';

const { POST: signUp } = await import('../app/api/tester/route.ts');
const acct = await import('../app/api/_routes/account-feedback.ts');
const ctl = await import('../app/api/cloud/feedback/route.ts');
const { ADMIN_MAILS_PER_HOUR } = await import('../app/lib/admin-notify.ts');

const SITE = 'https://powerguardian.cloud';
const ADMIN = process.env.ADMIN_EMAIL!;
const toAdmin = () => mails.filter((m) => m.to === ADMIN);
let ipN = 0;
const tester = (o: Record<string, unknown> = {}) => signUp(new Request(SITE + '/api/tester', {
  method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': `10.9.0.${++ipN}` },
  body: JSON.stringify({ email: 'Nina@Example.com', name: 'Nina', country: 'NL', ups: 'Eaton 5PX', protects: ['nas'], ups_count: 1, heard: 'Reddit', consent: true, website: '', ...o }),
}));

console.log('tester sign-up');
let n0 = toAdmin().length;
let r = await tester({ name: '<img src=x onerror=alert(1)> Nina', ups: 'Eaton <b>5PX</b> & "APC"', heard: 'https://evil.example/x' });
const m = toAdmin().at(-1)!;
check('a new sign-up mails the admin once', r.status === 200 && toAdmin().length === n0 + 1);
check('subject: "New tester sign-up — <address>" (the validated, lower-case address, nothing typed besides)', m.subject === 'New tester sign-up — nina@example.com', m.subject);
check('the mail has the form fields and a button to /admin/testers', m.text.includes('Country: NL') && m.text.includes('Number of UPSes: 1') && m.text.includes('Protects: NAS')
  && m.html.includes('href="https://powerguardian.cloud/admin/testers"'));
check('visitor text is escaped in the HTML (no tags, no attributes from the visitor)', !m.html.includes('<img src=x') && m.html.includes('&lt;img src=x onerror=alert(1)&gt;') && m.html.includes('Eaton &lt;b&gt;5PX&lt;/b&gt; &amp; &quot;APC&quot;'));
check('a URL the visitor typed stays text, never a link', m.html.includes('https://evil.example/x') && !m.html.includes('href="https://evil.example'));
check('…and the visitor\'s name is not in the subject', !m.subject.includes('Nina') && !m.subject.includes('<'));
n0 = toAdmin().length;
r = await tester({ name: 'Nina again' });
check('the same address again: 200, and no second admin mail', r.status === 200 && toAdmin().length === n0);
n0 = toAdmin().length;
r = await tester({ email: 'bot@spam.example', website: 'http://spam' });
check('a honeypot hit mails nobody', r.status === 200 && toAdmin().length === n0);

console.log('\nfeedback');
const A = lic('site-n', 'owner@n.test');
seed(A);
const sid = await createSession('owner@n.test');
n0 = toAdmin().length;
r = await acct.POST(new Request(SITE + '/api/account/feedback', { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'pg_session=' + sid, origin: SITE },
  body: JSON.stringify({ kind: 'bug', text: 'Line one <script>alert(1)</script>\nSubject: injected\r\nBcc: x@evil.test' }) }));
const f = toAdmin().at(-1)!;
check('new feedback from the website mails the admin once', r.status === 200 && toAdmin().length === n0 + 1);
check('subject: kind and the account\'s address only', f.subject === 'New feedback (Problem) — owner@n.test', f.subject);
check('the customer\'s text in its own box, escaped, line breaks kept as text', f.html.includes('Written by the customer') && f.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') && !f.html.includes('<script>alert')
  && f.text.includes('Subject: injected') && !f.subject.includes('injected'));
check('a button to /admin/feedback', f.html.includes('href="https://powerguardian.cloud/admin/feedback"'));
n0 = toAdmin().length;
r = await ctl.POST(new Request(SITE + '/api/cloud/feedback', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + A.token },
  body: JSON.stringify({ kind: 'idea', text: 'More graphs', version: '0.1.123' }) }));
check('feedback from a controller: one mail, with license and version', r.status === 200 && toAdmin().length === n0 + 1 && toAdmin().at(-1)!.subject === 'New feedback (Idea) — owner@n.test'
  && toAdmin().at(-1)!.text.includes('License: site-n') && toAdmin().at(-1)!.text.includes('Version: 0.1.123'));
n0 = toAdmin().length;
r = await acct.POST(new Request(SITE + '/api/account/feedback', { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'pg_session=' + sid, origin: SITE }, body: JSON.stringify({ kind: 'bug', text: '' }) }));
check('invalid feedback (not stored): no mail', r.status === 400 && toAdmin().length === n0);

console.log('\nno ADMIN_EMAIL, failed send');
delete process.env.ADMIN_EMAIL;
const all0 = mails.length;
r = await tester({ email: 'noadmin@example.com' });
check('without ADMIN_EMAIL the sign-up still works (stored, confirmation sent), no admin mail', r.status === 200 && kv.has('tester:noadmin@example.com') && mails.length === all0 + 1 && mails.at(-1)!.to === 'noadmin@example.com');
process.env.ADMIN_EMAIL = ADMIN;
const realFetch = globalThis.fetch;
(globalThis as any).fetch = async (url: string, init: any) => {
  if (String(url).includes('api.brevo.com') && JSON.parse(init.body).to[0].email === ADMIN) return new Response('down', { status: 500 });
  return realFetch(url, init);
};
r = await acct.POST(new Request(SITE + '/api/account/feedback', { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'pg_session=' + sid, origin: SITE }, body: JSON.stringify({ kind: 'idea', text: 'still stored' }) }));
check('a failed admin mail never fails the feedback (200, stored)', r.status === 200 && [...kv.values()].some((v) => v.includes('still stored')));
(globalThis as any).fetch = realFetch;

console.log('\ncap: at most ' + ADMIN_MAILS_PER_HOUR + ' admin mails per hour');
const capKey = [...kv.keys()].find((k) => k.startsWith('rl:admin-mail:'))!;
const used = parseInt(kv.get(capKey)!, 10);
n0 = toAdmin().length;
for (let i = 0; i < ADMIN_MAILS_PER_HOUR - used + 5; i++) await tester({ email: `cap${i}@example.com` });
check(`exactly ${ADMIN_MAILS_PER_HOUR} admin mails in the hour, the rest not sent`, toAdmin().length - n0 === ADMIN_MAILS_PER_HOUR - used && parseInt(kv.get(capKey)!, 10) === ADMIN_MAILS_PER_HOUR, `${toAdmin().length - n0} sent, used ${used}`);
check('…while every sign-up itself was stored and confirmed', [...Array(ADMIN_MAILS_PER_HOUR - used + 5).keys()].every((i) => kv.has(`tester:cap${i}@example.com`) && mails.some((x) => x.to === `cap${i}@example.com`)));
done();
