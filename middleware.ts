import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { APEX_HOST, WWW_HOST } from '@/app/lib/host';

// SEC-15: security headers on every dynamic response (public/_headers carries the same set for static files).
// No script-src/style-src here: Next.js pages run inline scripts, so a script policy would need nonces first.
export const BASE_CSP = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'";
const COMMON: Record<string, string> = {
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // No payment API in the browser: PayPal runs server-side (create/capture order), so nothing here needs it.
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};
// The hand-built pages (app/lib/page-html.ts) send their own, stricter CSP and Referrer-Policy (SSO widens
// form-action to the controller, the confirm pages need Referrer-Policy same-origin): never stack ours on them.
const OWN_POLICY = ['/api/auth/', '/login/mfa', '/sso/', '/console/'];

export function securityHeaders(pathname: string): Record<string, string> {
  if (OWN_POLICY.some((p) => pathname.startsWith(p))) return { ...COMMON };
  return { ...COMMON, 'Content-Security-Policy': BASE_CSP, 'Referrer-Policy': 'strict-origin-when-cross-origin' };
}

function withHeaders(response: NextResponse, pathname: string): NextResponse {
  for (const [k, v] of Object.entries(securityHeaders(pathname))) response.headers.set(k, v);
  return response;
}

export function middleware(request: NextRequest) {
  // LOGIN-1: one host. www.powerguardian.cloud → powerguardian.cloud (permanent, path and query kept), so the
  // session cookie and the sign-in link always live on the same host.
  const host = (request.headers.get('host') ?? request.nextUrl.host).toLowerCase().replace(/:\d+$/, '');
  const { pathname, search } = request.nextUrl;
  if (host === WWW_HOST) {
    return withHeaders(NextResponse.redirect(`https://${APEX_HOST}${pathname}${search}`, 308), pathname);
  }

  if (pathname.startsWith('/account') || pathname.startsWith('/admin')) {
    const session = request.cookies.get('pg_session')?.value;
    if (!session) {
      return withHeaders(NextResponse.redirect(new URL('/login', request.url)), pathname);
    }
  }

  return withHeaders(NextResponse.next(), pathname);
}

export const config = {
  // Every path (www must redirect everywhere) except Next's own build assets.
  matcher: ['/((?!_next/static|_next/image).*)'],
};
