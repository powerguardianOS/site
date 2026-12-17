'use client'

import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import CheckInbox, { isInstalledApp } from './check-inbox'
import { passkeySupported, conditionalSupported, requestFromJson, credentialJson, postJson, cancelled } from '@/app/lib/webauthn-client'

// LOGIN-1: /login?error=link is where a used, expired or unknown sign-in link lands (app/api/auth/verify).
// CLOUD-MFA: error=timeout (the two-step page waited too long) and error=codes (too many wrong codes).
// PASSKEY-AUDIT: error=gone (the account was deleted while this sign-in ran).
const NOTICES: Record<string, string> = {
  link: 'This sign-in link has expired or was already used.',
  timeout: 'Your sign-in took too long.',
  codes: 'Too many wrong codes.',
  gone: 'This account no longer exists. You can sign up again with this address.',
}

export default function LoginPage() {
  return (
    <Suspense fallback={<LoginForm notice="" />}>
      <LoginWithParams />
    </Suspense>
  )
}

function LoginWithParams() {
  const params = useSearchParams()
  const e = params.get('error') ?? ''
  return <LoginForm notice={Object.prototype.hasOwnProperty.call(NOTICES, e) ? NOTICES[e] : ''} />
}

// CLOUD-AUTH (Roy 2026-11, the UniFi model): e-mail, password with "Forgot password?", ONE main button "Sign in", and a
// visible "Use your passkey" under it.
//   - a password → POST /api/auth/password → the two-step page (or straight in for an account without two-step);
//   - no password typed (or the account has none: then the password is simply wrong) → the e-mail link as before
//     (LOGIN-2: one request mails a link; "Check your inbox" follows it when it is opened in this browser; the installed
//     home-screen app also gets a 6-digit code);
//   - "Forgot password?" → the e-mail link; a new password is set on the account page afterwards;
//   - "Use your passkey" → the browser's passkey dialog (any of this site's passkeys); a passkey is both steps. The
//     e-mail field's own suggestions (autofill) offer the passkey too where the browser supports it.
// The answers never say whether an address exists or has a password.
const isNext = (n: unknown): n is string => typeof n === 'string' && n.startsWith('/') && !n.startsWith('//')

const field = 'w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-3 text-base text-white placeholder-zinc-600 focus:outline-none focus:border-zinc-500 transition-colors [color-scheme:dark]'

function LoginForm({ notice }: { notice: string }) {
  const linkError = notice !== ''
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState<'' | 'signin' | 'forgot' | 'passkey'>('')
  const [sent, setSent] = useState<'' | 'link' | 'forgot'>('')
  const [error, setError] = useState('')
  const [pk, setPk] = useState(false)
  const condAbort = useRef<AbortController | null>(null)
  const emailRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    setPk(passkeySupported())
    try { localStorage.removeItem('pg_pk') } catch { /* the old per-device passkey hint (PASSKEYS-1 B2) is not used any more */ }
  }, [])

  // A credential from the browser → the server. Signs in (and leaves the page) or says it did not work.
  const finishPasskey = useCallback(async (c: Credential | null): Promise<boolean> => {
    const credential = credentialJson(c)
    if (!credential) return false
    const r = await postJson('/api/auth/passkey/verify', { credential })
    if (r.ok && isNext(r.data.next)) { window.location.assign(r.data.next); return true }
    if (r.data?.error === 'gone') { window.location.assign('/login?error=gone'); return true } // the account was deleted
    return false
  }, [])

  // Autofill: this site's passkeys in the e-mail field's suggestions, where the browser supports it.
  useEffect(() => {
    if (!pk || sent) return
    let stop = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const run = async () => {
      if (stop || !(await conditionalSupported())) return
      const o = await postJson('/api/auth/passkey/options', {})
      if (stop || !o.ok) return
      const ac = new AbortController(); condAbort.current = ac
      timer = setTimeout(() => { ac.abort(); run() }, 110_000) // a fresh challenge before this one expires
      try {
        const c = await navigator.credentials.get(requestFromJson(o.data.publicKey as Record<string, unknown>, { mediation: 'conditional', signal: ac.signal }))
        clearTimeout(timer)
        if (!(await finishPasskey(c)) && !stop) setError('That passkey did not work. Try again, or sign in with your email.')
      } catch { clearTimeout(timer) }
    }
    run()
    return () => { stop = true; clearTimeout(timer); condAbort.current?.abort() }
  }, [pk, sent, finishPasskey])

  const signInWithPasskey = async () => {
    setError('')
    if (!pk) { setError('This browser cannot use passkeys. Sign in with your email instead.'); return }
    condAbort.current?.abort()
    setLoading('passkey')
    try {
      const o = await postJson('/api/auth/passkey/options', {})
      if (!o.ok) { setError(o.status === 429 ? 'Too many tries. Wait a few minutes and try again.' : 'Something went wrong. Try again.'); return }
      const c = await navigator.credentials.get(requestFromJson(o.data.publicKey as Record<string, unknown>))
      if (await finishPasskey(c)) return
      setError('That passkey did not work. Try again, or sign in with your email.')
    } catch (e) {
      if (!cancelled(e)) setError('That passkey did not work. Try again, or sign in with your email.')
    } finally {
      setLoading('')
    }
  }

  const askLink = async (): Promise<number> => {
    const r = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, app: isInstalledApp() }),
    })
    return r.status
  }

  const sendLink = async (why: 'link' | 'forgot') => {
    const status = await askLink()
    if (status === 429) setError('Too many requests. Try again later.')
    else if (status === 400) setError('Enter a valid email address.')
    else if (status !== 200) setError('Something went wrong. Try again.')
    else setSent(why)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    setLoading('signin')
    try {
      if (!password) { await sendLink('link'); return }
      const r = await postJson('/api/auth/password', { email, password })
      if (r.ok && isNext(r.data.next)) { window.location.assign(r.data.next); return }
      setPassword('')
      if (r.status === 401) setError('Wrong email or password. Try again, or leave the password empty to get a sign-in link.')
      else if (r.status === 429) setError('Too many tries. Wait 15 minutes, or leave the password empty to get a sign-in link.')
      else if (r.status === 400) setError('Enter a valid email address.')
      else if (r.status === 503) setError('Signing in with a password is not available right now. Leave the password empty to get a sign-in link.')
      else setError('Something went wrong. Try again.')
    } catch {
      setError('Something went wrong. Try again.')
    } finally {
      setLoading('')
    }
  }

  const forgot = async () => {
    setError('')
    if (!emailRef.current?.checkValidity() || !email) { emailRef.current?.focus(); setError('Enter your email first. We send you a sign-in link.'); return }
    setLoading('forgot')
    try { await sendLink('forgot') } catch { setError('Something went wrong. Try again.') } finally { setLoading('') }
  }

  return (
    <div className="flex flex-col items-center justify-center px-4 py-24 md:py-32">
      <div className="w-full max-w-sm space-y-6">

        <div className="text-center space-y-1">
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-[#00C66F]/10 border border-[#00C66F]/20 mb-3">
            <svg width="28" height="32" viewBox="0 0 128 140" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
              <path d="M64 8 L112 28 V72 C112 100 94 122 64 132 C34 122 16 100 16 72 V28 L64 8Z" fill="none" stroke="#00C66F" strokeWidth="10" strokeLinejoin="round"/>
              <path d="M72 32 L48 72 H62 L52 108 L80 68 H66 L72 32Z" fill="#00C66F"/>
            </svg>
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">Sign in to PowerGuardian</h1>
          <p className="text-sm text-zinc-500">No password? Leave it empty and we email you a sign-in link.</p>
        </div>

        {linkError && !sent && (
          <div id="link-expired" role="alert" className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm">
            <p className="font-medium text-amber-200">{notice}</p>
            <p className="mt-1 text-amber-100/70">Sign in again below.</p>
          </div>
        )}

        {sent ? (
          <div className="space-y-3">
            <CheckInbox email={email} withCode={isInstalledApp()} onReset={() => { setSent(''); setError('') }} onResend={async () => (await askLink().catch(() => 0)) === 200} />
            {sent === 'forgot' && (
              <p id="forgot-next" className="text-center text-xs text-zinc-500">After you sign in, set a new password under Password on your account page.</p>
            )}
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3" id="signin-form">
            <div>
              <label htmlFor="signin-email" className="mb-1.5 block text-sm text-zinc-400">Email</label>
              <input
                id="signin-email"
                ref={emailRef}
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoComplete={pk ? 'username webauthn' : 'username'}
                inputMode="email"
                autoCapitalize="none"
                spellCheck={false}
                autoFocus={linkError}
                placeholder="you@example.com"
                className={field}
              />
            </div>
            <div>
              <label htmlFor="signin-password" className="mb-1.5 block text-sm text-zinc-400">Password</label>
              <input
                id="signin-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                placeholder="Optional"
                className={field}
              />
              <div className="mt-1 flex justify-end">
                <button type="button" id="forgot-password" onClick={forgot} disabled={loading !== ''}
                  className="inline-flex min-h-[44px] items-center text-sm text-[#00C66F] hover:underline disabled:opacity-50">
                  {loading === 'forgot' ? 'Sending…' : 'Forgot password?'}
                </button>
              </div>
            </div>
            <button
              type="submit"
              id="signin-submit"
              disabled={loading !== ''}
              className="w-full bg-[#00C66F] text-black font-medium py-3 rounded-lg text-base hover:bg-[#00b564] transition-colors disabled:opacity-50"
            >
              {loading === 'signin' ? (password ? 'Signing in…' : 'Sending…') : 'Sign in'}
            </button>
            {error && <p id="signin-error" role="alert" className="text-sm text-red-400">{error}</p>}
            <div className="text-center">
              <button type="button" id="use-passkey" onClick={signInWithPasskey} disabled={loading !== ''}
                className="inline-flex min-h-[44px] items-center gap-2 text-sm text-zinc-300 hover:text-white disabled:opacity-50">
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="9" cy="8" r="4"/><path d="M2 21v-1a6 6 0 0 1 9.5-4.9"/><circle cx="18" cy="13" r="2.5"/><path d="M18 15.5V21l1.5-1.2M18 18.5h1.5"/></svg>
                {loading === 'passkey' ? 'Waiting for your passkey…' : 'Use your passkey'}
              </button>
            </div>
          </form>
        )}

        <p className="text-center text-xs text-zinc-600">
          No account yet?{' '}
          <Link href="/register" className="text-zinc-400 hover:text-white transition-colors">
            Create account
          </Link>
        </p>
      </div>
    </div>
  )
}
