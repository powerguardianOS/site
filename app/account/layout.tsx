export const runtime = 'edge';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { getSession } from '@/app/lib/session';
import AccountTabs from './components/AccountTabs';
import PlainEmail from '@/app/components/PlainEmail';

export default async function AccountLayout({ children }: { children: React.ReactNode }) {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get('pg_session')?.value;
  if (!sessionId) {
    redirect('/login');
  }
  const email = await getSession(sessionId);
  if (!email) {
    redirect('/login');
  }

  const adminEmail = process.env.ADMIN_EMAIL;
  const isAdmin = !!adminEmail && email.toLowerCase() === adminEmail.toLowerCase();

  return (
    <div className="mx-auto max-w-5xl px-4 py-8 md:px-6 md:py-12 space-y-6">
      {/* Account sub-header: who is signed in, and Sign out as a calm secondary button (a POST: never prefetched,
          never triggered by a link elsewhere). The only Sign out for this browser; the menus have none. */}
      <div className="flex items-center justify-between gap-3 border-b border-zinc-800 pb-4">
        <div className="flex min-w-0 items-center gap-2 text-sm text-zinc-500">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#00C66F]" />
          <span id="account-email" className="truncate"><PlainEmail email={email} /></span>
        </div>
        <div className="flex shrink-0 items-center gap-4">
          {isAdmin && (
            <Link href="/admin" prefetch={false} className="text-xs text-[#00C66F] hover:underline">
              Admin →
            </Link>
          )}
          <form action="/api/auth/logout" method="post">
            <button id="sign-out" type="submit"
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-white/15 bg-white/[0.03] px-3.5 text-sm font-medium text-white/85 transition-colors hover:border-white/30 hover:bg-white/[0.08] hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00C66F] sm:min-h-[36px]">
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0">
                <path d="M8 3.5H5A1.5 1.5 0 0 0 3.5 5v10A1.5 1.5 0 0 0 5 16.5h3" />
                <path d="M12.5 6.5 16 10l-3.5 3.5M16 10H7.5" />
              </svg>
              Sign out
            </button>
          </form>
        </div>
      </div>

      <AccountTabs />

      {children}
    </div>
  );
}
