export const runtime = 'edge';

// CLOUD-MFA: the two-step page of the sign-in (after the sign-in link, before the session).
//   verify: "Enter the 6-digit code from your authenticator app" (or a recovery code).
//   setup:  accounts that manage sites must turn it on first: QR code, "Add to authenticator app" on phones, the key to
//           type by hand, then the code. Afterwards the 10 recovery codes are shown once.
// Same-origin POST only; 5 tries per pending sign-in and 10 per account per 15 minutes, then a new link is needed.
// PASSKEYS-1: a passkey is the other second step. verify: "Use a passkey" (when the account has one) next to the code;
// setup: "Use a passkey" as the first choice, the authenticator app below. The page loads public/mfa-passkey.js, which
// talks JSON to POST /login/mfa?passkey=options|verify|register-options|register (same cookie, same limits).
// CLOUD-AUTH (UniFi model, Roy 2026-11): verify shows ONE method — the account's primary one (the authenticator app,
// else a passkey) — with the 6-digit code in separate boxes (public/login-step.js; a plain field without script). Under
// it "Verify with Email (ro••••ma@gmail.com)" and "Other methods", an inline list of the other methods this account has
// (Passkey, Authenticator app, Recovery codes; the e-mail code only once, as "Verify with Email"); ?m=… picks one.
// The e-mail code is only offered after a PASSWORD: after the e-mail link or mail code it would be the same factor twice.
// It is 6 digits, mailed on request (3 per pending sign-in, 5 per account per hour), kept as sha256(code|pending id).
// Security review (CLOUD-AUTH): an e-mail code is a weak second step. Signed in with password + e-mail code the session
// is NOT two-step (mfa:false): a controller then asks its own authenticator code, and the account page's step-up still
// wants a passkey / app / recovery code. And a password alone never sets up two-step for an account that has none yet
// (setup mode): the mailbox is proven with a mailed code first, so a leaked password cannot bind an attacker's app.
import { NextResponse } from 'next/server';
import { page, esc, sameOrigin, CSP_PASSKEY } from '@/app/lib/page-html';
import { twoStep, requestOptions, creationOptions, finishAssertion, finishRegistration, deleteAllPasskeys } from '@/app/lib/passkeys';
import { WebAuthnError } from '@/app/lib/webauthn';
import { logAudit } from '@/app/lib/audit';
import { getPending, savePending, dropPending, stepCookieValue, withSession, STEP_MAX_TRIES, NoAccountError, goneToLogin, GONE_PATH, type PendingSignIn } from '@/app/lib/signin-step';
import { getAccount } from '@/app/lib/accounts';
import { getSession } from '@/app/lib/session';
import { activityCtx } from '@/app/lib/client-info';
import { securityMail } from '@/app/lib/security-mail';
import { redeemCode, enableMfa, openSecret, base32, otpauthUri, qrSvg, groupKey, codeAttemptsExceeded, getMfa, deleteMfa } from '@/app/lib/mfa';
import { sha, sameHex, sixDigits } from '@/app/lib/signin-code';
import { maskForStep } from '@/app/lib/password';
import { sendEmail } from '@/app/lib/email';
import { rateLimited } from '@/app/lib/ratelimit';

const gone = (request: Request, why: 'timeout' | 'codes') =>
  NextResponse.redirect(new URL('/login?error=' + why, request.url), { status: 303, headers: { 'Cache-Control': 'no-store' } });
// LOGIN-2: the two-step page can be open in two tabs (the mail link's and the one that asked); once one finished, the
// other goes to the account instead of "took too long". A session only exists after the full sign-in.
const timedOut = async (request: Request) => {
  const raw = /(?:^|;\s*)pg_session=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1] ?? '';
  let cookie = ''; try { cookie = decodeURIComponent(raw); } catch { /* not ours */ }
  if (cookie && await getSession(cookie).catch(() => null)) {
    return NextResponse.redirect(new URL('/account', request.url), { status: 303, headers: { 'Cache-Control': 'no-store' } });
  }
  return gone(request, 'timeout');
};

// CLOUD-AUTH: the same field shown as six boxes (public/login-step.js puts the digits in them; paste and one-time-code
// autofill go to the one real field).
const codeBoxes = (id: string, autofocus: boolean) =>
  `<label for="${id}" class="small lbl">6-digit code</label><div class="otp">` +
  `<input id="${id}" name="code" class="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" ` +
  `maxlength="7" placeholder="123456" required${autofocus ? ' autofocus' : ''}>` +
  `<div class="otp-boxes" aria-hidden="true">${'<span></span>'.repeat(6)}</div></div>`;

const PK_HEAD = { 'Content-Security-Policy': CSP_PASSKEY };
const PK_SCRIPT = '<script src="/mfa-passkey.js" defer></script>';
const STEP_SCRIPT = '<script src="/login-step.js" defer></script>';
const pkError = '<p class="err" id="pk-error" role="alert" hidden></p>';

type Method = 'totp' | 'passkey' | 'recovery' | 'email';
const MAIL_CODE_TTL_S = 600;
const MAIL_CODES_PER_SIGNIN = 3;

// The second steps this pending sign-in may use, the primary one first.
async function methodsFor(p: PendingSignIn): Promise<Method[]> {
  const [ts, rec] = await Promise.all([twoStep(p.email), getMfa(p.email)]);
  const out: Method[] = [];
  if (ts.totp) out.push('totp');
  if (ts.passkeys > 0) out.push('passkey');
  if (rec && rec.recovery.length > 0) out.push('recovery');
  if (p.method === 'password') out.push('email'); // never after the e-mail link or mail code: the same factor twice
  return out;
}

const METHOD_TEXT: Record<Exclude<Method, 'email'>, [string, string]> = {
  passkey: ['Passkey', 'Face ID, Touch ID, Windows Hello or your phone'],
  totp: ['Authenticator app', 'The 6-digit code from the app'],
  recovery: ['Recovery codes', 'One of the codes you saved'],
};
const mailSent = (p: PendingSignIn) => !!p.mail && p.mail.exp > Date.now();
// Setup after a password: the mailbox must be proven before an app or passkey can be bound.
const needsMailProof = (p: PendingSignIn) => p.mode === 'setup' && p.method === 'password' && !p.mail_ok;

async function render(p: PendingSignIn, error = '', status = 200, want: string | null = null): Promise<Response> {
  const err = error ? `<p class="err" id="mfa-error" role="alert">${esc(error)}</p>` : '';
  if (p.mode === 'verify') {
    const methods = await methodsFor(p);
    const m: Method = methods.includes(want as Method) ? want as Method : methods[0] ?? 'recovery';
    const masked = esc(maskForStep(p.email));
    let lead = '', panel = '';
    if (m === 'totp') {
      lead = 'Enter the 6-digit code from your authenticator app.';
      panel = `<form method="post" action="/login/mfa" class="card" id="mfa-totp"><input type="hidden" name="m" value="totp">${err}${codeBoxes('mfa-code', true)}` +
        `<button type="submit" id="mfa-submit">Verify</button></form>`;
    } else if (m === 'passkey') {
      lead = 'Confirm it is you with your passkey.';
      panel = `<div class="card" id="pk-box" data-pk="verify" hidden>${err}${pkError}<button type="button" id="mfa-passkey">Use your passkey</button>` +
        `<p class="small" style="margin-top:12px">Face ID, Touch ID, Windows Hello or your phone.</p></div>` +
        `<p class="small" id="pk-unsupported" hidden style="margin-top:16px">This browser cannot use passkeys. Choose another method below, or open the sign-in on the device with your passkey.</p>`;
    } else if (m === 'recovery') {
      lead = 'Enter one of the recovery codes you saved.';
      panel = `<form method="post" action="/login/mfa" class="card" id="mfa-recovery-form"><input type="hidden" name="m" value="recovery">${err}` +
        `<label for="mfa-recovery" class="small lbl">Recovery code</label>` +
        `<input id="mfa-recovery" name="recovery" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="abcde-fghij" required autofocus>` +
        `<button type="submit" id="mfa-recovery-submit">Verify</button><p class="small" style="margin-top:12px">Each recovery code works once.</p></form>`;
    } else if (mailSent(p)) {
      lead = `Enter the 6-digit code we sent to <b id="mfa-email-to">${masked}</b>.`;
      panel = `<form method="post" action="/login/mfa" class="card" id="mfa-email-form"><input type="hidden" name="m" value="email">${err}${codeBoxes('mfa-email-code', true)}` +
        `<button type="submit" id="mfa-email-submit">Verify</button></form>` +
        `<form method="post" action="/login/mfa" class="alt"><input type="hidden" name="send" value="email"><button type="submit" class="link" id="mfa-email-resend">Send a new code</button></form>`;
    } else {
      lead = `We send a 6-digit code to <b id="mfa-email-to">${masked}</b>.`;
      panel = `<form method="post" action="/login/mfa" class="card"><input type="hidden" name="send" value="email">${err}<button type="submit" id="mfa-email-send">Send code</button></form>`;
    }
    const viaEmail = methods.includes('email') && m !== 'email'
      ? `<form method="post" action="/login/mfa" class="alt"><input type="hidden" name="send" value="email"><button type="submit" class="link" id="mfa-email">Verify with Email (${masked})</button></form>`
      : '';
    // The e-mail code is never in the list: it is either the method shown or "Verify with Email" right above (never twice).
    const others = methods.filter((x) => x !== m && x !== 'email');
    const item = (x: Exclude<Method, 'email'>) => { const [name, sub] = METHOD_TEXT[x]; return `<li><a href="/login/mfa?m=${x}" data-method="${x}">${name}<small>${sub}</small></a></li>`; };
    const other = others.length
      ? `<details class="other" id="mfa-other"${viaEmail ? '' : ' style="margin-top:16px"'}><summary>Other methods</summary><ul class="methods">${(others as Exclude<Method, 'email'>[]).map(item).join('')}</ul></details>`
      : '';
    return page(status, 'Two-step sign-in', `<p>${lead}</p>${panel}${viaEmail}${other}${m === 'passkey' ? PK_SCRIPT : ''}${STEP_SCRIPT}`, PK_HEAD);
  }
  if (needsMailProof(p)) {
    const masked = esc(maskForStep(p.email));
    const err2 = error ? `<p class="err" id="mfa-error" role="alert">${esc(error)}</p>` : '';
    return page(status, 'Confirm your email first',
      `<p>Your account manages sites, so it needs two-step sign-in. Before you set it up, confirm it is you with a code we send to <b id="mfa-email-to">${masked}</b>.</p>` +
      (mailSent(p)
        ? `<form method="post" action="/login/mfa" class="card" id="mfa-email-form"><input type="hidden" name="m" value="email">${err2}${codeBoxes('mfa-email-code', true)}` +
          `<button type="submit" id="mfa-email-submit">Continue</button></form>` +
          `<form method="post" action="/login/mfa" class="alt"><input type="hidden" name="send" value="email"><button type="submit" class="link" id="mfa-email-resend">Send a new code</button></form>`
        : `<form method="post" action="/login/mfa" class="card"><input type="hidden" name="send" value="email">${err2}<button type="submit" id="mfa-email-send">Send code</button></form>`) +
      STEP_SCRIPT, PK_HEAD);
  }
  const secret = p.setup_secret ? await openSecret(p.email, p.setup_secret) : null;
  if (!secret) return page(503, 'Two-step sign-in is not available right now', '<p>Please try again in a few minutes.</p>');
  const key = base32(secret);
  const uri = otpauthUri(p.email, key);
  return page(status, 'Set up two-step sign-in',
    `<p>Your account manages sites, so signing in needs a second step: a passkey on this device, or a code from an authenticator app on your phone.</p>` +
    `<div class="card" id="pk-box" data-pk="setup" hidden><p style="margin-bottom:12px"><b>Recommended:</b> a passkey (Face ID, Touch ID, Windows Hello or your phone)</p>${pkError}` +
    `<button type="button" id="mfa-passkey-setup">Add a passkey</button></div><p class="or" id="pk-or" hidden>or use an authenticator app</p>` +
    `<div class="card">` +
    `<p style="margin-bottom:12px"><b>1.</b> Add PowerGuardian to your authenticator app (for example Google Authenticator, Microsoft Authenticator or 1Password)</p>` +
    `<a class="btn phone-only" id="mfa-add-app" href="${esc(uri)}">Add to authenticator app</a>` +
    `<div class="qr" id="mfa-qr" style="display:flex;justify-content:center;margin:12px 0">${qrSvg(uri)}</div>` +
    `<p class="small">Or scan the code, or type this key:</p><p id="mfa-key" style="font-family:ui-monospace,Menlo,monospace;color:var(--fg);overflow-wrap:anywhere;font-size:15px;-webkit-user-select:all;user-select:all">${esc(groupKey(key))}</p>` +
    `</div>` +
    `<form method="post" action="/login/mfa" class="card"><p style="margin-bottom:12px"><b>2.</b> Type the code the app shows</p>${err}${codeBoxes('mfa-code', false)}` +
    `<button type="submit" id="mfa-submit">Turn on and sign in</button></form>` + PK_SCRIPT + STEP_SCRIPT, PK_HEAD);
}

const pkJson = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

// The passkey half of this page (JSON, called by public/mfa-passkey.js).
async function passkeyStep(request: Request, action: string, id: string, p: PendingSignIn): Promise<Response> {
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return pkJson({ ok: false, error: 'json' }, 415);
  const bind = 'step:' + id;
  if (action === 'options') {
    if (p.mode !== 'verify' || (await twoStep(p.email)).passkeys === 0) return pkJson({ ok: false, error: 'no_passkey' }, 409);
    return pkJson({ ok: true, publicKey: await requestOptions('step', bind, p.email) });
  }
  if ((action === 'register-options' || action === 'register') && needsMailProof(p)) return pkJson({ ok: false, error: 'email_first' }, 403);
  if (action === 'register-options') {
    if (p.mode !== 'setup') return pkJson({ ok: false, error: 'not_setup' }, 409);
    return pkJson({ ok: true, publicKey: await creationOptions('step-register', bind, p.email) });
  }
  if (action !== 'verify' && action !== 'register') return pkJson({ ok: false, error: 'unknown' }, 400);
  if (action === 'verify' ? p.mode !== 'verify' : p.mode !== 'setup') return pkJson({ ok: false, error: 'wrong_mode' }, 409);
  const body = (await request.json().catch(() => null)) as { credential?: unknown; device?: unknown } | null;

  let limited: boolean;
  try { limited = await codeAttemptsExceeded(p.email); } catch { return pkJson({ ok: false, error: 'unavailable' }, 503); }
  if (limited) { await dropPending(id); return pkJson({ ok: false, error: 'too_many', next: '/login?error=codes' }, 429); }

  try {
    if (action === 'verify') {
      const r = await finishAssertion('step', bind, (body?.credential ?? {}) as never, p.email);
      await dropPending(id);
      const res = await withSession(pkJson({ ok: true, next: p.next }), p.email, true, request, { method: p.method, via: 'passkey' });
      await logAudit({ actor: p.email, role: 'owner', action: 'signin.passkey', email: p.email, detail: `two-step · ${r.name}` });
      return res;
    }
    const r = await finishRegistration('step-register', bind, p.email, (body?.credential ?? {}) as never, '', body?.device);
    await dropPending(id);
    const res = await withSession(pkJson({ ok: true, next: p.next, recovery_codes: r.recovery_codes ?? [] }), p.email, true, request, { method: p.method, via: 'passkey' });
    // after the session: an account deleted while the passkey was stored never gets a line or a mail (see the catch)
    await logAudit({ actor: p.email, role: 'owner', action: 'passkey.add', email: p.email, detail: r.passkey.name, ...activityCtx(request) });
    await securityMail(p.email, 'passkey.add', { name: r.passkey.name, ...activityCtx(request) }); // B2: on every add
    return res;
  } catch (e) {
    // The account went meanwhile: not a try, not a refused passkey, nothing in its (deleted) activity.
    if (e instanceof NoAccountError) {
      await dropPending(id);
      if (action === 'register') { await deleteAllPasskeys(p.email); await deleteMfa(p.email); } // what this setup just stored
      return pkJson({ ok: false, error: 'gone', next: GONE_PATH }, 410);
    }
    const code = e instanceof WebAuthnError ? e.code : 'error';
    if (action === 'verify') await logAudit({ actor: p.email, role: 'owner', action: 'signin.passkey_refused', email: p.email, detail: code, ...activityCtx(request) });
    const tries = p.tries + 1;
    if (tries >= STEP_MAX_TRIES) { await dropPending(id); return pkJson({ ok: false, error: 'too_many', next: '/login?error=codes' }, 401); }
    await savePending(id, { ...p, tries });
    return pkJson({ ok: false, error: code === 'cred_exists' ? 'exists' : 'failed', left: STEP_MAX_TRIES - tries }, 401);
  }
}

export async function GET(request: Request) {
  const p = await getPending(stepCookieValue(request));
  if (!p) return timedOut(request);
  return render(p, '', 200, new URL(request.url).searchParams.get('m'));
}

// CLOUD-AUTH: mail a 6-digit code (only after a password): the second step, or the mailbox proof before a setup.
// A new code replaces the last one.
async function sendMailCode(id: string, p: PendingSignIn): Promise<Response> {
  if (p.method !== 'password' || !(p.mode === 'verify' || needsMailProof(p))) return render(p, 'Use one of the methods below.', 409);
  if ((p.mail?.sent ?? 0) >= MAIL_CODES_PER_SIGNIN) return render(p, 'Too many codes sent for this sign-in. Use another method, or start again.', 429, 'email');
  try {
    if (await rateLimited(`mail2:${p.email}`, 5, 3600, true)) return render(p, 'Too many codes sent. Use another method, or try again in an hour.', 429, 'email');
  } catch {
    return page(503, 'Sign-in is not available right now', '<p>Please try again in a minute.</p>');
  }
  const code = sixDigits();
  const next: PendingSignIn = { ...p, mail: { h: await sha(code + '|' + id), exp: Math.min(p.exp, Date.now() + MAIL_CODE_TTL_S * 1000), sent: (p.mail?.sent ?? 0) + 1 } };
  try {
    await sendEmail(p.email, `Your PowerGuardian verification code: ${code}`,
      `Your verification code: ${code}\n\nSomeone signed in to your PowerGuardian account with your password and asked for this code. `
      + `It expires in ${MAIL_CODE_TTL_S / 60} minutes.\n\nNot you? Do not share the code. Sign in with the email link and set a new password on your account page.\n\n— PowerGuardian`,
      { heading: 'Your verification code', lead: 'Enter this code on the sign-in page. Not you? Do not share it, and set a new password.', code });
  } catch (err) {
    console.error('[mfa] verification mail not sent:', err instanceof Error ? err.message : 'error');
    return render(p, 'Could not send the code. Try again, or use another method.', 503, 'email');
  }
  await savePending(id, next);
  return render(next, '', 200, 'email');
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) return page(403, 'This sign-in did not start here', '<p><a href="/login">Back to sign in</a></p>');
  const id = stepCookieValue(request);
  const p = await getPending(id);
  const action = new URL(request.url).searchParams.get('passkey');
  let exists = true;
  try { exists = !p || !!(await getAccount(p.email)); } catch { // the store failed: nothing is decided, the sign-in stays
    return action !== null ? pkJson({ ok: false, error: 'unavailable' }, 503) : page(503, 'Sign-in is not available right now', '<p>Please try again in a minute.</p>');
  }
  if (p && !exists) { // the account was deleted during this sign-in
    await dropPending(id);
    return action !== null ? pkJson({ ok: false, error: 'gone', next: GONE_PATH }, 410) : goneToLogin(request);
  }
  if (action !== null) return p ? passkeyStep(request, action, id, p) : pkJson({ ok: false, error: 'timeout', next: '/login?error=timeout' }, 410);
  if (!p) return timedOut(request);
  try {
    return await codeStep(request, id, p);
  } catch (e) {
    if (!(e instanceof NoAccountError)) throw e;
    await dropPending(id); // deleted between the check above and the session: no try counted, nothing logged
    return goneToLogin(request);
  }
}

// The code half of this page (form posts): authenticator, recovery code, mailed code, or the app's setup.
async function codeStep(request: Request, id: string, p: PendingSignIn): Promise<Response> {
  const form = await request.formData().catch(() => null);
  if (form?.get('send') === 'email') return sendMailCode(id, p);
  const want = String(form?.get('m') ?? '') || null;
  const code = String(form?.get('code') ?? form?.get('recovery') ?? '');

  let limited: boolean;
  try { limited = await codeAttemptsExceeded(p.email); } catch { return page(503, 'Sign-in is not available right now', '<p>Please try again in a minute.</p>'); }
  if (limited) { await dropPending(id); return gone(request, 'codes'); }
  // The try is counted BEFORE the check (KV has no atomic increment: parallel guesses each still cost a try).
  const tries = p.tries + 1;
  if (tries > STEP_MAX_TRIES) { await dropPending(id); return gone(request, 'codes'); }
  await savePending(id, { ...p, tries });

  const mailCodeOk = async () => {
    const digits = code.replace(/\D/g, '');
    return p.method === 'password' && mailSent(p) && /^\d{6}$/.test(digits) && sameHex(await sha(digits + '|' + id), p.mail!.h);
  };
  if (needsMailProof(p)) {
    // Setup after a password: first the mailbox proof; only then the QR code / passkey.
    if (want === 'email' && await mailCodeOk()) {
      const proven: PendingSignIn = { ...p, tries: 0, mail_ok: true, mail: undefined };
      await savePending(id, proven);
      return render(proven);
    }
  } else if (p.mode === 'verify' && want === 'email') {
    // CLOUD-AUTH: the mailed code (only ever set after a password, see sendMailCode). Not two-step: mfa stays false.
    if (await mailCodeOk()) {
      await dropPending(id);
      return withSession(NextResponse.redirect(new URL(p.next, request.url), 303), p.email, false, request, { method: p.method, via: 'email' });
    }
  } else if (p.mode === 'verify') {
    const r = await redeemCode(p.email, code);
    if (r.ok) {
      await dropPending(id);
      if (r.via === 'recovery') {
        const res = page(200, 'Signed in with a recovery code',
          `<p>That recovery code is now used up. You have <b id="mfa-left">${r.left}</b> left.</p>` +
          `<p>${r.left && r.left > 3 ? 'You can make new ones on your account page.' : 'Make new ones on your account page soon, or set up your authenticator app again.'}</p>` +
          `<div class="card"><a class="btn" id="mfa-continue" href="${esc(p.next)}">Continue</a></div>`);
        return withSession(new NextResponse(res.body, res), p.email, true, request, { method: p.method, via: 'recovery' });
      }
      return withSession(NextResponse.redirect(new URL(p.next, request.url), 303), p.email, true, request, { method: p.method, via: 'totp' });
    }
  } else {
    const secret = p.setup_secret ? await openSecret(p.email, p.setup_secret) : null;
    const codes = secret ? await enableMfa(p.email, secret, code) : null;
    if (codes) {
      await dropPending(id);
      const res = page(200, 'Save your recovery codes',
        `<p>Two-step sign-in is on. If you lose your phone, each of these codes lets you sign in once. Keep them somewhere safe, like a password manager. They are shown only now.</p>` +
        `<div class="card"><ol id="mfa-codes" style="margin:0;padding-left:28px;font-family:ui-monospace,Menlo,monospace;font-size:16px;line-height:1.9;color:var(--fg);-webkit-user-select:all;user-select:all">` +
        codes.map((c) => `<li>${esc(c)}</li>`).join('') + `</ol></div>` +
        `<div class="card"><a class="btn" id="mfa-continue" href="${esc(p.next)}">I saved my recovery codes</a></div>`);
      await logAudit({ actor: p.email, role: 'owner', action: 'mfa.on', email: p.email, detail: 'at sign-in', ...activityCtx(request) });
      await securityMail(p.email, 'totp.on', activityCtx(request)); // B2
      return withSession(new NextResponse(res.body, res), p.email, true, request, { method: p.method, via: 'totp' });
    }
  }
  // SESSIONS-1: a wrong code after a valid first step is worth telling the owner (repeats within an hour count up).
  await logAudit({ actor: p.email, role: 'owner', action: 'auth.mfa_failed', email: p.email, detail: 'at sign-in', ...activityCtx(request) });

  if (tries >= STEP_MAX_TRIES) { await dropPending(id); return gone(request, 'codes'); }
  const left = `${STEP_MAX_TRIES - tries} ${STEP_MAX_TRIES - tries === 1 ? 'try' : 'tries'} left.`;
  const why = want === 'email' ? (mailSent(p) ? 'That code did not work. Use the code from our newest email.' : 'That code has expired. Send a new one.')
    : want === 'recovery' ? 'That recovery code did not work.'
    : 'That code did not work. Check the time on your phone and try the newest code.';
  return render({ ...p, tries }, `${why} ${left}`, 401, want);
}
