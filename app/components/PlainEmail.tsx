// SSO-UI: an e-mail address in a server-rendered page, shown as the plain address.
// Cloudflare's Email Obfuscation rewrites any address it finds in an HTML text node into a "[email protected]" link.
// The route-handler pages turn it off with Cache-Control: no-transform (app/lib/page-html.ts), but on Cloudflare Pages
// a React page's own Cache-Control always wins over next.config or middleware headers. So here the address is never
// one text node: <wbr> splits it right before the "@" (also a sensible line break), and what the browser shows and
// copies is still exactly the address.
export default function PlainEmail({ email }: { email: string }) {
  const at = email.lastIndexOf('@');
  if (at < 1) return <>{email}</>;
  return <>{email.slice(0, at)}<wbr />@{email.slice(at + 1)}</>;
}
