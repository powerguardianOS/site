'use client';

// CLOUD-UPD: the account's tabs, one route each in app/account/[[...tab]] (one edge function): Sites (/account),
// Updates (/account/updates) and Account (/account/settings: password, two-step, passkeys, sessions).
// prefetch={false}: next-on-pages cannot answer Next's segment prefetches for an optional catch-all route (404 / 500
// "infinite loop" on Cloudflare), so the account tabs fetch on click only; the click itself works.
import { useEffect } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const TABS = [
  { href: '/account', label: 'Sites' },
  { href: '/account/updates', label: 'Updates' },
  { href: '/account/settings', label: 'Account' },
] as const;

export default function AccountTabs() {
  const path = usePathname();
  // Old bookmarks and links: /account#account was the lower part of My sites; it is its own tab now.
  useEffect(() => {
    const go = () => { if (location.pathname === '/account' && location.hash === '#account') location.replace('/account/settings'); };
    go();
    window.addEventListener('hashchange', go);
    return () => window.removeEventListener('hashchange', go);
  }, []);
  return (
    <nav id="account-tabs" aria-label="Account" className="flex flex-wrap gap-x-6">
      {TABS.map(({ href, label }) => {
        const active = path === href;
        return (
          <Link key={href} href={href} prefetch={false} aria-current={active ? 'page' : undefined}
            className={`inline-flex min-h-[44px] items-center border-b-2 text-[15px] transition-colors sm:min-h-[36px] ${active ? 'border-[#00C66F] font-semibold text-white' : 'border-transparent text-white/50 hover:text-white/80'}`}>
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
