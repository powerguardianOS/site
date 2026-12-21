import type { NextRequest } from 'next/server';
import type { RouteTable } from '@/app/lib/route-table';
import * as options from '@/app/api/_routes/passkey-options';
import * as verify from '@/app/api/_routes/passkey-verify';

// /api/auth/passkey/options and /api/auth/passkey/verify in one edge function (see route-table.ts).
export const PASSKEY_ROUTES: RouteTable<NextRequest> = { options, verify };
