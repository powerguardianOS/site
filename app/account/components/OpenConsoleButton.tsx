'use client';

import { useEffect, useState } from 'react';

interface Props {
  licenseId: string;
  name: string;
}

// Replaces the old direct link to the relay with the controller's raw,
// permanent license token baked into the URL. Instead this mints a
// short-lived scoped session server-side (see /api/account/relay-session)
// and opens that — the long-lived token never reaches the browser.
//
// The console opens in this same tab (Roy, 2026-11): no new tab, so no about:blank first and no window.open after a
// fetch (which popup blockers and iOS treat badly); the console's "All sites" brings you back here.
//
// ACCOUNT-UI: the whole site tile is the click target (a transparent button over the tile); the small "Open ↗" in the
// tile's corner is its visible affordance. Place it inside a `relative` tile.
export default function OpenConsoleButton({ licenseId, name }: Props) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function openConsole() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/account/relay-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ license_id: licenseId }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not open console');
        setLoading(false);
        return;
      }
      window.location.assign(data.console_url); // stays "Opening…" until the console page arrives
    } catch {
      setError('Network error');
      setLoading(false);
    }
  }
  // Back from the console (page restored from the back/forward cache): the tile is a tile again, not "Opening…".
  useEffect(() => {
    const reset = (e: PageTransitionEvent) => { if (e.persisted) setLoading(false); };
    window.addEventListener('pageshow', reset);
    return () => window.removeEventListener('pageshow', reset);
  }, []);

  return (
    <>
      <button onClick={openConsole} disabled={loading} aria-label={`Open Console · ${name}`}
        className="open-console absolute inset-0 z-0 rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-[#00C66F] disabled:cursor-wait" />
      <span aria-hidden="true" className={`open-affordance pointer-events-none absolute right-4 top-4 rounded-md px-1.5 py-0.5 text-xs font-medium ${error ? 'text-red-400' : 'text-[#00C66F] bg-[#00C66F]/10'}`}>
        {loading ? 'Opening…' : error ? 'Try again' : 'Open ↗'}
      </span>
      {error && <span role="alert" className="sr-only">Could not open the console: {error}</span>}
    </>
  );
}
