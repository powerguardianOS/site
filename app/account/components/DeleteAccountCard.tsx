'use client';

// DEL-1 (right to erasure): "Delete account", the last quiet line on the Account tab. It opens inline (no modal): what
// goes, the licenses that end with it, the address typed back, then the account's fresh step-up (StepUp, the same one
// as for a password). The server checks all of it again (POST /api/account/delete).
import { useState } from 'react';
import Link from 'next/link';
import StepUp from './StepUp';
import { postJson } from '@/app/lib/webauthn-client';
import { CONTACT_EMAIL, mailto } from '@/app/lib/contact';
import type { RunningLicense } from '@/app/lib/tenant-admin';

const planName = (p: string) => p.charAt(0).toUpperCase() + p.slice(1);
const until = (s: string | null) => (s ? new Date(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'no end date');

export default function DeleteAccountCard({ email, licenses: initial }: { email: string; licenses: RunningLicense[] }) {
  const [open, setOpen] = useState(false);
  const [licenses, setLicenses] = useState(initial);
  const [typed, setTyped] = useState('');
  const [ack, setAck] = useState(false);
  const [stepUp, setStepUp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [deleted, setDeleted] = useState(false);

  const matches = typed.trim().toLowerCase() === email.toLowerCase();
  const ready = matches && (licenses.length === 0 || ack);
  const reset = () => { setTyped(''); setAck(false); setStepUp(false); setError(''); };

  const run = async () => {
    setBusy(true); setError('');
    const r = await postJson('/api/account/delete', { confirm: typed, end_licenses: ack ? licenses.map((l) => l.id) : [] });
    setBusy(false);
    if (r.ok) { setDeleted(true); return; }
    if (r.status === 403 && r.data.error === 'step_up') { setStepUp(true); return; }
    setStepUp(false);
    if (r.status === 409 && Array.isArray(r.data.licenses)) { setLicenses(r.data.licenses as unknown as RunningLicense[]); setAck(false); }
    setError(String(r.data.message ?? 'Something went wrong. Try again.'));
  };

  if (deleted) {
    return (
      <section id="delete-account" className="mt-2 space-y-3 rounded-2xl border border-white/10 bg-zinc-900/60 p-4 text-sm sm:p-5">
        <p id="delete-account-done" role="status" className="text-white">Your account is deleted. We sent a confirmation to {email}.</p>
        <Link href="/" className="inline-flex min-h-[44px] items-center text-[#00C66F] hover:underline">Go to the home page</Link>
      </section>
    );
  }

  return (
    <section id="delete-account" className="text-sm">
      <p className="text-white/65">
        Delete account{' · '}
        <button id="delete-account-open" aria-expanded={open} onClick={() => { setOpen(!open); reset(); }}
          className="inline-flex min-h-[44px] items-center text-red-300 hover:underline sm:min-h-0">
          {open ? 'Close' : 'Delete…'}
        </button>
      </p>

      {open && (
        <div className="mt-2 space-y-4 rounded-2xl border border-red-500/30 bg-zinc-900/60 p-4 sm:p-5">
          <p className="text-sm text-white/70">
            This deletes your account and everything in it for good: your sites and their licenses, passkeys, password,
            two-step settings and sign-in history. Every device is signed out. It cannot be undone. Our security log keeps
            its entries about the account for up to 13 months. You can sign up again later with the same address; that
            starts a new, empty account.
          </p>

          {licenses.length > 0 && (
            <div id="delete-account-licenses" className="space-y-2 rounded-lg border border-amber-400/40 bg-amber-400/10 p-3 text-sm text-amber-100">
              <p className="font-medium">
                {licenses.length === 1 ? 'This license is still running. It ends' : `These ${licenses.length} licenses are still running. They end`} with the account:
              </p>
              <ul className="list-disc space-y-1 pl-5">
                {licenses.map((l) => (
                  <li key={l.id}>{l.site_name || 'Unnamed site'}: {planName(l.plan)}, runs until {until(l.expires_at)}</li>
                ))}
              </ul>
              <p>
                The time left on {licenses.length === 1 ? 'it' : 'them'} is lost. {licenses.length === 1 ? 'It' : 'They'} cannot be
                restored or moved to another account, and controllers that use {licenses.length === 1 ? 'it' : 'them'} are no
                longer linked to PowerGuardian Cloud; they keep protecting your equipment locally. Questions about a license? Ask us first at{' '}
                <a href={mailto('Delete my account')} className="underline">{CONTACT_EMAIL}</a>.
              </p>
              <label className="flex min-h-[44px] items-start gap-3">
                <input id="delete-account-ack" type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5 h-4 w-4 accent-red-500" />
                <span>I understand that {licenses.length === 1 ? 'this license ends' : 'these licenses end'} now.</span>
              </label>
            </div>
          )}

          <div className="space-y-2">
            <label htmlFor="delete-account-confirm" className="block text-sm text-white/70">Type your e-mail address to confirm</label>
            <input id="delete-account-confirm" type="email" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off"
              spellCheck={false} placeholder={email}
              className="w-full min-h-[44px] bg-zinc-950 border border-zinc-800 rounded-lg px-3 text-base text-white placeholder-zinc-700 focus:outline-none focus:border-red-400" />
          </div>
          {error && <p className="text-sm text-red-400" role="alert" id="delete-account-error">{error}</p>}

          {stepUp ? (
            <StepUp what="to delete your account" onCancel={() => setStepUp(false)} onDone={run} />
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row">
              <button id="delete-account-go" onClick={run} disabled={busy || !ready}
                className="min-h-[44px] px-5 py-2.5 rounded-lg bg-red-500/90 text-white text-sm font-medium disabled:opacity-40">
                {busy ? 'Deleting…' : 'Delete my account'}
              </button>
              <button onClick={() => { setOpen(false); reset(); }} className="min-h-[44px] px-4 py-2.5 rounded-lg text-sm text-zinc-400">Cancel</button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
