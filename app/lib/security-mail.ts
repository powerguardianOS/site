// B2 (review): a short mail to the account's own address whenever its sign-in security changes (a passkey added or
// removed, the authenticator app turned on or off, new recovery codes, CLOUD-AUTH: a password set, changed or removed)
// or a passkey looked copied. A passkey's name is text the owner (or someone with their session) typed: it is never
// turned into a link (renderEmailHtml noLinks; cleanName below also drops anything that looks like one). Says what, from which device and place, and where to look.
// Sent after the change: a mail that fails is logged and never undoes or blocks it.
import { sendEmail } from '@/app/lib/email';
import { siteBase } from '@/app/lib/host';
import { CONTACT_EMAIL } from '@/app/lib/contact';

// A passkey's name (and the device / place shown): no markup and no web address, in the HTML and the plain-text part
// alike (a mail app links a bare address by itself). Addresses: "://", "www.", or a dotted name followed by a slash;
// "Pixel 8.Pro" or "MacBook.Air" stay.
const URLISH = /\S*:\/\/\S*|\bwww\.\S*|\S+\.[a-z]{2,}\/\S*/gi;
export function cleanName(s: unknown): string {
  const t = typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(URLISH, '').replace(/\s+/g, ' ').trim() : '';
  return t.slice(0, 60);
}

export type SecurityEvent = 'passkey.add' | 'passkey.remove' | 'passkey.backup' | 'totp.on' | 'totp.off' | 'recovery.new' | 'passkey.cloned'
  | 'password.set' | 'password.change' | 'password.remove';
const SUBJECT: Record<SecurityEvent, string> = {
  'passkey.add': 'A passkey was added to your PowerGuardian account',
  'passkey.remove': 'A passkey was removed from your PowerGuardian account',
  'passkey.backup': 'A passkey of your PowerGuardian account changed how it is stored',
  'totp.on': 'Two-step sign-in was turned on for your PowerGuardian account',
  'totp.off': 'The authenticator app was turned off for your PowerGuardian account',
  'recovery.new': 'New recovery codes were made for your PowerGuardian account',
  'passkey.cloned': 'A passkey for your PowerGuardian account was refused',
  'password.set': 'A password was set for your PowerGuardian account',
  'password.change': 'The password of your PowerGuardian account was changed',
  'password.remove': 'The password of your PowerGuardian account was removed',
};
const WHAT: Partial<Record<SecurityEvent, string>> = {
  'totp.off': 'Codes from the authenticator app no longer work for signing in.',
  'recovery.new': 'The old recovery codes no longer work.',
  'password.set': 'You can now sign in with your email address and this password.',
  'password.change': 'The old password no longer works.',
  'password.remove': 'Signing in now uses the link in your email.',
};

export async function securityMail(email: string, kind: SecurityEvent, raw: { name?: string; device?: string; place?: string; ip?: string; signedOut?: number } = {}): Promise<void> {
  const ctx = { ...raw, name: cleanName(raw.name), device: cleanName(raw.device), place: cleanName(raw.place) };
  const url = siteBase() + '/account/settings'; // the Account tab: passkeys, password, signed-in devices
  const what = kind === 'passkey.add' ? `Passkey: ${ctx.name || 'Passkey'}.`
    : kind === 'passkey.remove' ? `Passkey: ${ctx.name || 'Passkey'}. It no longer works for signing in.`
    : kind === 'passkey.backup' ? `Passkey: ${ctx.name || 'Passkey'}. It signed in reporting a different backup state than before (for example, it moved into a password manager that syncs it). The sign-in was allowed.`
    : kind === 'totp.on' ? 'An authenticator app now gives the second step.'
    : WHAT[kind] ? WHAT[kind]!
    : `"${ctx.name || 'Passkey'}" signed with a counter that went backwards, which can mean a copy of it. The sign-in was refused.`;
  const from = [ctx.device, ctx.place, ctx.ip].filter(Boolean).join(' · ');
  // CLOUD-AUTH: a password change signs out every other device
  const out = kind.startsWith('password.')
    ? `\n${ctx.signedOut ? `${ctx.signedOut} other ${ctx.signedOut === 1 ? 'device was' : 'devices were'} signed out of PowerGuardian Cloud` : 'Any other devices were signed out of PowerGuardian Cloud'}; the device that made the change stays signed in.`
      + ' Sign-in links and sign-ins that were still in progress stopped working.'
      + ' A controller console you are already signed in to keeps its own session until it ends.'
    : '';
  const text = `${what}${out}${from ? `\nFrom: ${from}.` : ''}\n\n`
    + (kind === 'passkey.cloned'
      ? 'If you did not try to sign in, remove that passkey in Sign-in & security on your account page.'
      : kind.startsWith('password.')
        ? 'If this was you, there is nothing to do. If not, sign in with the email link, open Sign-in & security on your account page, sign out the other devices and set a new password.'
        : kind === 'passkey.add' || kind === 'totp.on'
          ? 'If this was you, there is nothing to do. If not, open Sign-in & security on your account page, sign out the other devices and remove it.'
          : 'If this was you, there is nothing to do. If not, open Sign-in & security on your account page, sign out the other devices and check your passkeys and two-step sign-in.')
    + '\n\n' + url + '\n\n— PowerGuardian';
  try {
    await sendEmail(email, SUBJECT[kind], text, { heading: SUBJECT[kind], button: { label: 'Open Sign-in & security', url }, noLinks: true });
  } catch (e) {
    console.error('[security-mail] not sent:', e instanceof Error ? e.message : 'error');
  }
}

// DEL-1: the last mail to an address whose owner deleted the account: what went, which licenses ended, how to come
// back, and whom to tell when it was not them. Sent after the removal; a mail that fails never undoes it.
export async function accountDeletedMail(email: string, ended: { plan: string; site_name: string | null; expires_at: string | null }[], ctx: { device?: string; place?: string; ip?: string } = {}): Promise<void> {
  const subject = 'Your PowerGuardian account was deleted';
  const from = [ctx.device, ctx.place, ctx.ip].filter(Boolean).join(' · ');
  const lic = ended.map((l) => `- ${l.site_name || 'Unnamed site'} (${l.plan.charAt(0).toUpperCase() + l.plan.slice(1)}${l.expires_at ? `, would have run until ${new Date(l.expires_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Amsterdam' })}` : ''})`).join('\n');
  const text = 'Your account and everything in it were deleted: your sites and their licenses, passkeys, password, two-step settings and sign-in history. All devices were signed out.'
    + (from ? `\nFrom: ${from}.` : '')
    + (ended.length ? `\n\nThese licenses ended with it and cannot be restored:\n${lic}\nControllers that used them are no longer linked to PowerGuardian Cloud; they keep protecting your equipment locally.` : '')
    + '\n\nYou can sign up again with this address at any time; that starts a new, empty account.'
    + `\n\nIf you did not do this, contact us right away: ${CONTACT_EMAIL}`
    + '\n\n— PowerGuardian';
  try {
    await sendEmail(email, subject, text, { heading: subject });
  } catch (e) {
    console.error('[security-mail] not sent:', e instanceof Error ? e.message : 'error');
  }
}
