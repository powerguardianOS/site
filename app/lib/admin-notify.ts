// Mail to the admin (ADMIN_EMAIL) for a new tester sign-up or a new feedback item, so nothing waits unseen in /admin.
// Visitor text never goes into the subject (only a validated e-mail address does); in the body it is escaped, never a
// link, and shown in its own box as the visitor's words. At most 30 of these mails per hour for the whole site, so a
// spam wave cannot fill the inbox. Runs after the answer (app/lib/defer) and never fails the sign-up or the feedback:
// a missing ADMIN_EMAIL, the cap, or a failed send is logged, nothing more.
import { sendEmail } from '@/app/lib/email';
import { siteBase } from '@/app/lib/host';
import { rateLimited } from '@/app/lib/ratelimit';
import { later } from '@/app/lib/defer';

export const ADMIN_MAILS_PER_HOUR = 30;

export type AdminNotice = {
  subject: string;                         // fixed text plus at most a validated e-mail address
  lead: string;                            // fixed text
  fields: [string, string][];              // label (fixed) / value (may be visitor text: escaped in the HTML)
  visitor?: { label: string; text: string };
  path: '/admin/testers' | '/admin/feedback';
  button: string;
};

const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

export async function sendAdminNotice(n: AdminNotice): Promise<'sent' | 'no_admin' | 'capped' | 'failed'> {
  const to = process.env.ADMIN_EMAIL?.trim();
  if (!to) { console.error('[admin-notify] ADMIN_EMAIL not set: no mail for', n.path); return 'no_admin'; }
  try {
    if (await rateLimited('admin-mail', ADMIN_MAILS_PER_HOUR, 3600, true)) { console.error('[admin-notify] over', ADMIN_MAILS_PER_HOUR, 'mails this hour: not sent'); return 'capped'; }
    const url = siteBase() + n.path;
    const text = [n.lead, n.fields.map(([k, v]) => `${k}: ${v || '—'}`).join('\n'), n.visitor ? `${n.visitor.label}:\n${n.visitor.text}` : '', url]
      .filter(Boolean).join('\n\n');
    await sendEmail(to, oneLine(n.subject), text, { lead: n.lead, fields: n.fields, visitor: n.visitor, button: { label: n.button, url } });
    return 'sent';
  } catch (err) {
    console.error('[admin-notify] not sent:', err instanceof Error ? err.message : 'error');
    return 'failed';
  }
}

// After the answer; never throws.
export const notifyAdmin = (n: AdminNotice) => later(() => sendAdminNotice(n));
