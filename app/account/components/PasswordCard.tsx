'use client';

// CLOUD-AUTH: the optional password. One quiet line on the account page ("Password: Not set · Set password"); the
// details open inline (no modal, no toast). Saving or removing needs the account's fresh step-up first (StepUp, the same
// one as for adding a passkey); the typed password waits in the form meanwhile and is saved right after.
import { useState } from 'react';
import StepUp from './StepUp';

export type PasswordStatus = { set: boolean; set_at: string | null };
type Mode = 'idle' | 'form' | 'remove' | 'stepup';

const MIN = 10;

async function call(body: unknown): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  try {
    const r = await fetch('/api/account/password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
  } catch {
    return { ok: false, status: 0, data: { message: 'No connection. Try again.' } };
  }
}

const fmt = (s: string | null) => (s ? new Date(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

export default function PasswordCard({ initial, email }: { initial: PasswordStatus; email: string }) {
  const [status, setStatus] = useState<PasswordStatus>(initial);
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<Mode>('idle');
  const [pending, setPending] = useState<'set' | 'remove'>('set');
  const [password, setPw] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const reset = () => { setMode('idle'); setPw(''); setShow(false); setError(''); };

  const run = async (action: 'set' | 'remove') => {
    setBusy(true); setError(''); setDone('');
    const r = await call(action === 'set' ? { action, password } : { action });
    setBusy(false);
    if (r.status === 403 && r.data.error === 'step_up') { setPending(action); setMode('stepup'); return; }
    if (!r.ok) { setError(String(r.data.message ?? 'Something went wrong. Try again.')); if (mode === 'stepup') setMode(action === 'set' ? 'form' : 'remove'); return; }
    setStatus({ set: r.data.set === true, set_at: (r.data.set_at as string | null) ?? null });
    const n = Number(r.data.signed_out ?? 0);
    const others = n > 0 ? ` ${n} other ${n === 1 ? 'device was' : 'devices were'} signed out.` : '';
    setDone((action === 'remove' ? 'Password removed. Sign in with the email link.' : status.set ? 'Password changed.' : 'Password saved. You can now sign in with it.') + others);
    reset();
  };

  const tooShort = [...password].length < MIN;

  return (
    <section id="password" className="text-sm">
      <p className="text-white/50">
        Password:{' '}
        <span id="password-state" className={status.set ? 'text-green-400' : 'text-white/70'}>{status.set ? 'Set' : 'Not set'}</span>
        {' · '}
        <button id="password-manage" aria-expanded={expanded} onClick={() => { setExpanded(!expanded); reset(); setDone(''); }}
          className="inline-flex min-h-[44px] items-center text-[#00C66F] hover:underline sm:min-h-0">
          {expanded ? 'Close' : status.set ? 'Manage' : 'Set password'}
        </button>
      </p>

      {expanded && (
        <div className="mt-2 space-y-4 rounded-2xl border border-white/10 bg-zinc-900/60 p-4 sm:p-5">
          <p id="password-text" className="text-sm text-white/50">
            {status.set
              ? `Set${status.set_at ? ` on ${fmt(status.set_at)}` : ''}. Sign in with your email and this password, then your second step. The email link keeps working.`
              : 'Optional. Sign in with your email and a password instead of waiting for the email link. The email link keeps working.'}
            {' '}Saving or removing it signs out your other devices.
          </p>
          {done && <p id="password-done" className="text-sm text-green-400" role="status">{done}</p>}

          {mode === 'idle' && (
            <div className="flex flex-col gap-2 sm:flex-row">
              <button id="password-set" onClick={() => { setMode('form'); setDone(''); }}
                className="min-h-[44px] px-5 py-2.5 rounded-lg bg-[#00C66F] text-black text-sm font-medium hover:bg-[#00b564]">
                {status.set ? 'Change password' : 'Set password'}
              </button>
              {status.set && (
                <button id="password-remove" onClick={() => { setMode('remove'); setDone(''); }}
                  className="min-h-[44px] px-4 py-2.5 rounded-lg border border-zinc-700 text-sm text-zinc-400 hover:border-red-500/60 hover:text-red-300">Remove password</button>
              )}
            </div>
          )}

          {mode === 'form' && (
            <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (!tooShort) run('set'); }}>
              {/* the account's address for password managers (they save the pair) */}
              <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />
              <label htmlFor="password-new" className="block text-sm text-white/70">{status.set ? 'New password' : 'Password'}</label>
              <div className="flex gap-2">
                <input id="password-new" type={show ? 'text' : 'password'} value={password} onChange={(e) => setPw(e.target.value)}
                  autoComplete="new-password" autoFocus minLength={MIN} maxLength={128}
                  className="min-h-[44px] flex-1 min-w-0 bg-zinc-950 border border-zinc-800 rounded-lg px-3 text-base text-white placeholder-zinc-600 focus:outline-none focus:border-[#00C66F] [color-scheme:dark]" />
                <button type="button" id="password-show" onClick={() => setShow(!show)} aria-pressed={show}
                  className="min-h-[44px] px-3 rounded-lg border border-zinc-700 text-sm text-zinc-300">{show ? 'Hide' : 'Show'}</button>
              </div>
              <p className="text-xs text-white/40">At least {MIN} characters. A password manager can make and keep one for you.</p>
              {error && <p className="text-sm text-red-400" role="alert" id="password-error">{error}</p>}
              <div className="flex flex-col gap-2 sm:flex-row">
                <button type="submit" id="password-save" disabled={busy || tooShort}
                  className="min-h-[44px] px-5 py-2.5 rounded-lg bg-[#00C66F] text-black text-sm font-medium disabled:opacity-50">{busy ? 'Saving…' : 'Save password'}</button>
                <button type="button" onClick={reset} className="min-h-[44px] px-4 py-2.5 rounded-lg text-sm text-zinc-400">Cancel</button>
              </div>
            </form>
          )}

          {mode === 'remove' && (
            <div className="space-y-3">
              <p className="text-sm text-white/70">Remove your password? Signing in then uses the email link{status.set ? ' (and your second step)' : ''}.</p>
              {error && <p className="text-sm text-red-400" role="alert" id="password-error">{error}</p>}
              <div className="flex flex-col gap-2 sm:flex-row">
                <button id="password-remove-go" onClick={() => run('remove')} disabled={busy}
                  className="min-h-[44px] px-5 py-2.5 rounded-lg bg-red-500/90 text-white text-sm font-medium disabled:opacity-50">{busy ? 'Removing…' : 'Remove password'}</button>
                <button onClick={reset} className="min-h-[44px] px-4 py-2.5 rounded-lg text-sm text-zinc-400">Cancel</button>
              </div>
            </div>
          )}

          {mode === 'stepup' && (
            <StepUp what={pending === 'set' ? 'to save your password' : 'to remove your password'}
              onCancel={() => setMode(pending === 'set' ? 'form' : 'remove')} onDone={() => run(pending)} />
          )}
        </div>
      )}
    </section>
  );
}
