export const runtime = 'edge';

import { dispatch } from '@/app/lib/route-table';
import { ACCOUNT_ROUTES } from '@/app/api/_routes/account-table';

type Ctx = { params: Promise<{ op: string[] }> };
export async function GET(req: Request, ctx: Ctx) { return dispatch(ACCOUNT_ROUTES, 'GET', (await ctx.params).op, req); }
export async function POST(req: Request, ctx: Ctx) { return dispatch(ACCOUNT_ROUTES, 'POST', (await ctx.params).op, req); }
