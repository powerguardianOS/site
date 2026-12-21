export const runtime = 'edge';

import type { NextRequest } from 'next/server';
import { dispatch } from '@/app/lib/route-table';
import { PASSKEY_ROUTES } from '@/app/api/_routes/passkey-table';

type Ctx = { params: Promise<{ op: string }> };
export async function POST(req: NextRequest, ctx: Ctx) { return dispatch(PASSKEY_ROUTES, 'POST', [(await ctx.params).op], req); }
