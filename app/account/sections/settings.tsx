import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import PasswordCard from '../components/PasswordCard';
import TwoStepCard from '../components/TwoStepCard';
import PasskeysCard from '../components/PasskeysCard';
import SecurityCard from '../components/SecurityCard';
import DeleteAccountCard from '../components/DeleteAccountCard';
import { getPasskeys, viewOf } from '@/app/lib/passkeys';
import { getSession, countSessions } from '@/app/lib/session';
import { clientInfo } from '@/app/lib/client-info';
import { getMfa, mfaRequired } from '@/app/lib/mfa';
import { getPassword } from '@/app/lib/password';
import { ownRunningLicenses } from '@/app/lib/tenant-admin';

// The Account tab (/account/settings): how this account signs in. Password, two-step, passkeys and the signed-in
// devices, one quiet line each that opens inline; last, Delete account (DEL-1). Was the lower part of My sites (/account#account still lands here).
export default async function Settings() {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get('pg_session')?.value ?? '';
  const email = (await getSession(sessionId, undefined, clientInfo(await headers()))) ?? '';
  if (!email) redirect('/login'); // the page may render before its layout's check
  // DEL-1: the global admin's own login runs PG Cloud and is never deleted from here (the server refuses it too)
  const isAdmin = email.toLowerCase() === (process.env.ADMIN_EMAIL ?? '').toLowerCase();
  const [mfa, required, pks, sessions, pw, running] = await Promise.all([
    getMfa(email),
    mfaRequired(email),
    getPasskeys(email),
    countSessions(email).catch(() => 1), // SESSIONS-1
    getPassword(email), // CLOUD-AUTH
    isAdmin ? [] : ownRunningLicenses(email), // DEL-1
  ]);
  const passkeys = (pks?.creds ?? []).map(viewOf);

  return (
    <div className="space-y-6">
      <h1 className="pg-display text-4xl text-white">Account</h1>
      <div id="account" className="space-y-1">
        {/* CLOUD-AUTH */}
        <PasswordCard initial={{ set: !!pw, set_at: pw?.set_at ?? null }} email={email} />
        {/* CLOUD-MFA */}
        <TwoStepCard initial={{ enabled: !!mfa?.totp, since: mfa?.created_at ?? null, recovery_left: mfa && (mfa.totp || passkeys.length) ? mfa.recovery.length : 0, required, passkeys: passkeys.length }} />
        <PasskeysCard initial={passkeys} totp={!!mfa?.totp} required={required} />
        {/* SESSIONS-1 */}
        <SecurityCard count={Math.max(1, sessions)} />
        {/* DEL-1 */}
        {!isAdmin && <DeleteAccountCard email={email} licenses={running} />}
      </div>
    </div>
  );
}
