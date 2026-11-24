export const runtime = 'edge';
export const dynamic = 'force-dynamic';

import { notFound } from 'next/navigation';
import MySites from '../sections/my-sites';
import Updates from '../sections/updates';
import Settings from '../sections/settings';

// /account (My sites), /account/updates (CLOUD-UPD) and /account/settings (the Account tab) are one route on purpose: on Cloudflare Pages every edge page
// route becomes its own ~1.4 MB function, and the Functions bundle has a 25 MiB limit (see app/admin/[[...path]]).
// The layout checks the session for both.
export default async function AccountPage({ params, searchParams }: {
  params: Promise<{ tab?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const tab = (await params).tab ?? [];
  if (tab.length === 0) return <MySites searchParams={await searchParams} />;
  if (tab.length === 1 && tab[0] === 'updates') return <Updates />;
  if (tab.length === 1 && tab[0] === 'settings') return <Settings />;
  notFound();
}
