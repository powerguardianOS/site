import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getSession } from '@/app/lib/session';
import { clientInfo } from '@/app/lib/client-info';
import { updatesPage } from '@/app/lib/updates-api';
import { twoStep } from '@/app/lib/passkeys';
import UpdatesView from '../components/UpdatesView';

// CLOUD-UPD V1: the Updates tab. Per software (Controller, PG OS) or per device; starting an update or changing the
// channel happens inline in the row and is confirmed with a passkey (the account's step-up). Data: app/lib/updates-api.ts.
export default async function Updates() {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get('pg_session')?.value ?? '';
  const email = (await getSession(sessionId, undefined, clientInfo(await headers()))) ?? '';
  if (!email) redirect('/login'); // the page may render before its layout's check: never list anything without a session
  const [{ sites, now }, ts] = await Promise.all([updatesPage(email), twoStep(email)]);
  return <UpdatesView initial={sites} now={now} passkey={ts.passkeys > 0} />;
}
