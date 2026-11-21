export const runtime = 'edge';

// CLOUD-UPD V1: the Updates tab's data (app/lib/updates-api.ts). Signed-in account only (ownerGuard); the account's own
// sites plus the sites shared with it, each with the person's role. Never another tenant's site, never who asked.
//   GET → { sites: UpdSite[], now }
import { ownerGuard } from '@/app/lib/owner';
import { updatesPage } from '@/app/lib/updates-api';
import { rateLimited } from '@/app/lib/ratelimit';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function GET(request: Request) {
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  // the page looks again every 10 s while something is on its way; this is far above that
  if (await rateLimited(`upd:list:${who.email}`, 300, 600)) return json({ error: 'too_many', message: 'Too many requests. Wait a minute.' }, 429);
  return json(await updatesPage(who.email));
}
