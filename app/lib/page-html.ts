// Small server-rendered pages for the sign-in steps (no client JS, works with any browser). Phone first.
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

const LOGO = '<svg width="28" height="32" viewBox="0 0 128 140" fill="none" aria-hidden="true"><path d="M64 8 L112 28 V72 C112 100 94 122 64 132 C34 122 16 100 16 72 V28 L64 8Z" stroke="#00C66F" stroke-width="10" stroke-linejoin="round"/><path d="M72 32 L48 72 H62 L52 108 L80 68 H66 L72 32Z" fill="#00C66F"/></svg>';

// CLOUD-AUTH: light and dark follow the device (prefers-color-scheme); colours are tokens, the brand green stays.
export const CSS = `:root{--bg:#060a14;--fg:#fafafa;--muted:#a1a1aa;--dim:#71717a;--card:rgba(9,9,11,.7);--line:#27272a;--line2:#3f3f46;--field:#09090b;--accent:#00C66F;--on-accent:#04140b;--link:#00C66F;--err:#f87171;--hover:rgba(255,255,255,.04);color-scheme:dark}
@media (prefers-color-scheme:light){:root{--bg:#f5f6f8;--fg:#0b1220;--muted:#52525b;--dim:#71717a;--card:#fff;--line:#e4e4e7;--line2:#d4d4d8;--field:#fff;--link:#047a45;--err:#c81e1e;--hover:rgba(0,0,0,.035);color-scheme:light}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font-family:system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-text-size-adjust:100%}
main{max-width:400px;margin:0 auto;padding:72px 16px 48px}.mark{display:flex;justify-content:center;margin-bottom:16px}
.mark span{display:inline-flex;align-items:center;justify-content:center;width:56px;height:56px;border-radius:16px;background:rgba(0,198,111,.1);border:1px solid rgba(0,198,111,.2)}
h1{font-size:24px;font-weight:600;letter-spacing:-.01em;text-align:center;margin:0 0 8px}p{color:var(--muted);font-size:15px;line-height:1.5;text-align:center;margin:0 0 8px}
b{color:var(--fg);font-weight:600}.card{margin-top:24px;border:1px solid var(--line);background:var(--card);border-radius:12px;padding:20px}
button,.btn{display:block;width:100%;min-height:48px;padding:14px;border:0;border-radius:10px;background:var(--accent);color:var(--on-accent);font-size:16px;font-weight:600;text-align:center;text-decoration:none;cursor:pointer;font-family:inherit}
button.secondary,.btn.secondary{background:transparent;color:var(--fg);border:1px solid var(--line2);font-weight:500;margin-top:12px}button.secondary:hover,.btn.secondary:hover{background:var(--hover)}
button.link{display:inline;width:auto;min-height:44px;padding:10px 4px;background:none;color:var(--link);font-weight:500;font-size:15px}
input{display:block;width:100%;min-height:48px;padding:12px 14px;margin:0 0 12px;background:var(--field);border:1px solid var(--line);border-radius:10px;color:var(--fg);font-size:16px;font-family:inherit}
input:focus{outline:none;border-color:var(--accent)}.code{font-size:24px;letter-spacing:.3em;text-align:center;font-variant-numeric:tabular-nums}
.lbl{display:block;text-align:left;margin:0 0 6px}.mono{font-family:ui-monospace,Menlo,monospace;color:var(--fg)}
.otp{position:relative;margin:0 0 12px}.otp input{margin:0}.otp-boxes{display:none}
.js .otp-boxes{display:grid;grid-template-columns:repeat(6,1fr);gap:8px}
.js .otp-boxes span{display:flex;align-items:center;justify-content:center;height:56px;border:1px solid var(--line);border-radius:10px;background:var(--field);font-size:24px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--fg)}
.js .otp.focus .otp-boxes span.on{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.js .otp input{position:absolute;inset:0;z-index:1;width:100%;height:100%;min-height:0;padding:0;border:0;background:transparent;color:transparent;caret-color:transparent;letter-spacing:0;font-size:16px;-webkit-text-fill-color:transparent}
.js .otp input::selection{background:transparent}
.err{color:var(--err);font-size:14px;text-align:left;margin:0 0 12px}summary::-webkit-details-marker{display:none}
[hidden]{display:none!important}.or{display:flex;align-items:center;gap:12px;margin:20px 0 0;color:var(--dim);font-size:13px}.or:before,.or:after{content:"";flex:1;border-top:1px solid var(--line)}
.alt{margin-top:16px;text-align:center}.alt form{margin:0}
details.other{margin-top:4px;text-align:center}details.other>summary{display:inline-flex;align-items:center;min-height:44px;cursor:pointer;list-style:none;color:var(--muted);font-size:15px}
details.other[open]>summary{color:var(--fg)}.methods{list-style:none;margin:8px 0 0;padding:0;border:1px solid var(--line);border-radius:12px;background:var(--card);text-align:left;overflow:hidden}
.methods li+li{border-top:1px solid var(--line)}.methods a,.methods button{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;min-height:56px;padding:12px 16px;margin:0;border:0;border-radius:0;background:none;color:var(--fg);font-size:15px;font-weight:500;text-align:left;text-decoration:none}
.methods a:hover,.methods button:hover{background:var(--hover)}.methods small{color:var(--dim);font-size:13px;font-weight:400}
@media (hover:hover) and (pointer:fine){.phone-only{display:none}}.small{font-size:13px;color:var(--dim)}a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
a.quiet{display:inline-flex;align-items:center;min-height:44px;color:var(--muted)}a.quiet:hover{color:var(--fg);text-decoration:none}
.acct{display:flex;align-items:center;gap:12px;min-height:48px;margin:0 0 16px;text-align:left;font-size:15px;color:var(--fg);overflow-wrap:anywhere}.avatar{flex:none;display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:50%;background:rgba(0,198,111,.14);color:var(--accent);font-weight:600;font-size:17px}`;

export const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export function page(status: number, title: string, body: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${esc(title)} · PowerGuardian</title><style>${CSS}</style></head>` +
    `<body><main><div class="mark"><span>${LOGO}</span></div><h1>${esc(title)}</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        // no-transform: Cloudflare then leaves the page as it is. Without it the zone's Email Obfuscation rewrites every
        // e-mail address in the HTML to a "[email protected]" link that only its own script (blocked by CSP) turns back.
        'Cache-Control': 'no-store, no-transform',
        // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on the form POST, and the POST
        // needs a real Origin to prove it came from this page. The URL never goes to another site either way.
        'Referrer-Policy': 'same-origin',
        'X-Frame-Options': 'DENY',
        'X-Robots-Tag': 'noindex',
        'Content-Security-Policy': CSP,
        ...extraHeaders,
      },
    },
  );
}

// PASSKEYS-1: the sign-in step pages that offer a passkey load one small static script from this origin
// (public/mfa-passkey.js) and call back to it; nothing else is allowed.
export const CSP_PASSKEY = "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

// Same-origin check for form POSTs from these pages: the browser's Origin must be this host.
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin || origin === 'null') return false;
  try { return new URL(origin).host === new URL(request.url).host; } catch { return false; }
}
