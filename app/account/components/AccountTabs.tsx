'use client';

// CLOUD-UPD: the account's tabs. "Account" is the lower part of My sites (two-step, passkeys, sessions).
import Link from 'next/link';
import { usePathname } from 'next/navigation';

export default function AccountTabs() {
  const path = usePathname();
  const tab = (href: string, label: string, active: boolean) => (
    <Link href={href} aria-current={active ? 'page' : undefined}
      className={`inline-flex min-h-[44px] items-center border-b-2 text-[15px] transition-colors sm:min-h-[36px] ${active ? 'border-[#00C66F] font-semibold text-white' : 'border-transparent text-white/50 hover:text-white/80'}`}>
      {label}
    </Link>
  );
  return (
    <nav id="account-tabs" aria-label="Account" className="flex flex-wrap gap-x-6">
      {tab('/account', 'Sites', path === '/account')}
      {tab('/account/updates', 'Updates', path === '/account/updates')}
      {tab('/account#account', 'Account', false)}
    </nav>
  );
}
