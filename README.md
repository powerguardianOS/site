This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Deploy: environment variables for CLOUD-AUTH (passwords)

Password sign-in needs its own secret in the Cloudflare Pages project (Settings → Variables and Secrets, as an encrypted
secret, for Production):

| Variable | Needed | What |
|---|---|---|
| `PASSWORD_PEPPER` | yes | Random string of at least 32 characters, e.g. the output of `openssl rand -base64 48`. Used as the HMAC key over every password before PBKDF2; never stored in KV, never logged. |
| `PASSWORD_PEPPER_PREVIOUS` | only when rotating | The old `PASSWORD_PEPPER` while a new one is rolled in. Hashes made with it still verify and are re-hashed with the new pepper at their next sign-in. Remove it once nobody depends on it (an old hash then fails closed and that person uses the email link). |

Without `PASSWORD_PEPPER` password sign-in and setting a password fail closed: a server log line (`[password] password
sign-in is off: …`) and a 503 ("not available right now, leave the password empty to get a sign-in link"). The email link,
passkeys and two-step keep working. Local test stacks set a fixed, non-secret test value (`scripts/cloud-dev.mjs`,
`tests/harness.mts`).

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
