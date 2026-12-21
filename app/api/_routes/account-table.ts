import type { RouteTable } from '@/app/lib/route-table';
import * as del from '@/app/api/_routes/account-delete';
import * as feedback from '@/app/api/_routes/account-feedback';
import * as mfa from '@/app/api/_routes/account-mfa';
import * as passkeys from '@/app/api/_routes/account-passkeys';
import * as password from '@/app/api/_routes/account-password';
import * as reconfirm from '@/app/api/_routes/account-reconfirm';
import * as reconfirmVerify from '@/app/api/_routes/account-reconfirm-verify';
import * as security from '@/app/api/_routes/account-security';
import * as stepUp from '@/app/api/_routes/account-step-up';
import * as updates from '@/app/api/_routes/account-updates';
import * as updatesInstall from '@/app/api/_routes/account-updates-install';
import * as updatesSchedule from '@/app/api/_routes/account-updates-schedule';
import * as updatesSettings from '@/app/api/_routes/account-updates-settings';

// /api/account/<op>. Static siblings (sites, relay-session) keep their own routes and win over this one.
export const ACCOUNT_ROUTES: RouteTable = {
  delete: del,
  feedback,
  mfa,
  passkeys,
  password,
  reconfirm,
  'reconfirm/verify': reconfirmVerify,
  security,
  'step-up': stepUp,
  updates,
  'updates/install': updatesInstall,
  'updates/schedule': updatesSchedule,
  'updates/settings': updatesSettings,
};
