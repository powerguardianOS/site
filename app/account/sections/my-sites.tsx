import { cookies, headers } from 'next/headers';
import { getAccountSummary } from '@/app/lib/license-db';
import SitesSection, { UnusedLicenses } from '../components/SitesSection';
import FeedbackCard from '../components/FeedbackCard';
import { getSession } from '@/app/lib/session';
import { clientInfo } from '@/app/lib/client-info';
import { sitesWithStatus } from '@/app/lib/site-summary';
import { accountView } from '@/app/lib/account-view';

// ACCOUNT-UI: "My sites". One calm tile per site (details live in the console), then one quiet line for licenses not in
// use. The account (password, two-step, passkeys, sessions) is the Account tab: sections/settings.tsx. Never internal ids ('default-site') or hostnames as names.
export default async function MySites({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get('pg_session')?.value ?? '';
  const email = (await getSession(sessionId, undefined, clientInfo(await headers()))) ?? '';
  const summary = await getAccountSummary(email);
  const params = searchParams;
  // Connector add-ons belong to a site and only raise its capacity — they are not sites or licenses of their own here.
  const withStatus = await sitesWithStatus(summary.licenses);
  const view = accountView(withStatus, summary.licenses);
  const none = view.sites.length === 0 && view.unused.length === 0;

  return (
    <div className="space-y-6">
      <h1 className="pg-display text-4xl text-white">My sites</h1>

      {none ? (
        <div className="pg-feature p-8 text-center space-y-4">
          <h2 className="text-xl font-semibold text-white">No active license</h2>
          <p className="text-sm text-zinc-400 max-w-sm mx-auto">
            Your account is created but you do not have an active plan yet. Choose a plan to start monitoring your UPS infrastructure.
          </p>
          <a href="/pricing" className="inline-flex px-6 py-3 rounded-full bg-[#00C66F] text-black font-medium text-sm hover:bg-[#00b564] transition">
            Upgrade now
          </a>
        </div>
      ) : (
        <SitesSection view={view} />
      )}

      {/* Licenses not in use and where to get more; the account itself is its own tab (/account/settings). */}
      <div className="flex flex-wrap items-start justify-between gap-x-6 border-t border-white/[0.06] pt-4">
        <UnusedLicenses unused={view.unused} open={params.add === '1'} />
        <a id="add-licenses" href="/pricing" className="ml-auto inline-flex min-h-[44px] items-center text-sm text-white/50 hover:text-white sm:min-h-0">+ Add licenses</a>
      </div>

      {/* FEEDBACK-1 */}
      <FeedbackCard />
    </div>
  );
}
