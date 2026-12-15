// CLOUD-UPD V1: what the Updates tab shows, as plain data (no KV, no React), shared by the page and its tests.
// The data comes from GET /api/account/updates (app/lib/updates.ts); this file only reads it.

export type UpdComponent = 'controller' | 'os';
export type UpdChannel = 'stable' | 'beta' | 'test';
export type JobState = 'queued' | 'downloading' | 'installing' | 'restarting' | 'staged_waiting' | 'done' | 'failed' | 'refused';

export const COMPONENTS: UpdComponent[] = ['controller', 'os'];
export const CHANNELS: UpdChannel[] = ['stable', 'beta', 'test'];
export const JOB_STATES: JobState[] = ['queued', 'downloading', 'installing', 'restarting', 'staged_waiting', 'done', 'failed', 'refused'];
export const JOB_FINAL: JobState[] = ['done', 'failed', 'refused'];

// Our own names for the channels (Settings → Updates on the controller uses the same).
export const CHANNEL_LABEL: Record<UpdChannel, string> = { stable: 'Official', beta: 'Release candidate', test: 'Early access' };
export const CHANNEL_HINT: Record<UpdChannel, string> = {
  stable: 'tested releases, recommended', beta: 'the next release, a few days early', test: 'newest first, can contain bugs',
};
export const COMPONENT_LABEL: Record<UpdComponent, string> = { controller: 'Controller', os: 'PG OS' };

// The oldest controller that reports `software` in its heartbeat.
export const MIN_CONTROLLER = '0.1.123';

export type SoftwarePart = { version: string; latest: string; available: boolean };
// kind (UPD-SCHED S3): an install, or a Reschedule / Cancel of the planned update (done or refused at once).
export type JobKind = 'install' | 'reschedule' | 'skip';
export type SoftwareJob = { id: string; component: UpdComponent; state: JobState; version: string; message: string; at: number; kind: JobKind };
// UPD-SCHED S3: the update the controller planned (software.schedule). Unix seconds; shown in the site's time zone.
// min/max: what Reschedule accepts now (the controller's own limits: its STAGE-1 phase, 30 days, security 72 hours).
export type SoftwareSchedule = {
  version: string; at: number; by: '' | 'cloud' | 'local'; moved_reason: string;
  os: boolean; security: boolean; held: boolean; phase_from: number; min: number; max: number;
};
// STAGE-1: how this controller is doing with the staged stable release (software.rollout, only reported for one).
export const ROLLOUT_STATES = ['waiting', 'held', 'eligible', 'installing', 'done', 'failed', 'rolled_back'] as const;
export type RolloutState = (typeof ROLLOUT_STATES)[number];
export type SoftwareRollout = { version: string; group: number; state: RolloutState; at: number; from: string };

export type Software = {
  v: 1;
  controller: SoftwarePart;
  os: SoftwarePart;
  channel: UpdChannel | '';
  channels: UpdChannel[];
  auto_update: boolean;
  // days: "tue,wed", "" = every day; null = this controller does not plan updates (older than UPD-SCHED): no window,
  // Reschedule or Cancel is ever sent to it.
  window: { enabled: boolean; start: string; end: string; tz: string; days: string | null } | null;
  cloud_allowed: boolean;
  checked_at: number;
  blocked: string;
  job: SoftwareJob | null;
  applied_seq: number;
  rollout: SoftwareRollout | null;
  schedule: SoftwareSchedule | null;
};

export type DesiredChange = {
  channel?: UpdChannel; auto_update?: boolean;
  update_window_days?: string; update_window_start?: string; update_window_end?: string;
};
export type SchedKind = 'reschedule' | 'skip';
export type Pending = {
  desired?: DesiredChange;
  request?: { id: string; component: UpdComponent; version: string; at: number; expired?: true; kind?: SchedKind; reschedule_at?: number; late?: true };
};

// One site as the Updates tab gets it. Never a hostname as a name, never the owner's e-mail.
export type UpdSite = {
  id: string;
  name: string;
  model: string | null;
  role: 'owner' | 'admin' | 'viewer';
  online: boolean;
  last_seen: number | null; // ms
  software: Software | null;
  pending: Pending | null;
};

export type RowKind = 'offline' | 'old' | 'off' | 'job' | 'available' | 'current' | 'unknown';
export type Row = {
  kind: RowKind;
  version: string;      // "0.1.122 → 0.1.123", "0.1.123", or "" when unknown
  latest: string;       // the version an Update would install ("" = nothing to install)
  state: string;        // the job line ("Updating…", "Failed: …"), or the reason there is no button
  canUpdate: boolean;   // an Update button for this person
  failed: boolean;
};

export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return 'moments ago';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export const canManage = (s: UpdSite) => s.role === 'owner' || s.role === 'admin';
export const lastSeen = (s: UpdSite, now = Date.now()) => (s.online ? 'Online' : s.last_seen ? `Last seen ${ago(s.last_seen, now)}` : 'Not seen yet');

// The channel and auto-update a site shows: what was asked from here and not yet applied wins (it is on its way).
export function settingsOf(s: UpdSite): { channel: UpdChannel | ''; auto: boolean; sending: boolean } {
  const d = s.pending?.desired;
  return {
    channel: d?.channel ?? s.software?.channel ?? '',
    auto: d?.auto_update ?? s.software?.auto_update ?? false,
    sending: !!d && (d.channel !== undefined || d.auto_update !== undefined || d.update_window_days !== undefined),
  };
}

const IN_PROGRESS: JobState[] = ['queued', 'downloading', 'installing', 'restarting'];

export function jobLine(job: SoftwareJob, blocked: string): string {
  if (IN_PROGRESS.includes(job.state)) return 'Updating…';
  if (job.state === 'staged_waiting') return `Waiting: ${blocked || job.message || 'the maintenance window'}`;
  if (job.state === 'failed' || job.state === 'refused') return `Failed: ${job.message || (job.state === 'refused' ? 'the controller did not accept it' : 'unknown error')}`;
  return '';
}

// The row of one site in one software card (Controller, PG OS).
export function rowFor(s: UpdSite, c: UpdComponent, now = Date.now()): Row {
  const sw = s.software;
  const part = sw?.[c];
  const version = part?.version ? (part.available && part.latest ? `${part.version} → ${part.latest}` : part.version) : '';
  const base = { version, latest: part?.available ? part.latest : '', canUpdate: false, failed: false };
  if (!s.online) return { ...base, kind: 'offline', state: lastSeen(s, now) };
  if (!sw) return { ...base, kind: 'old', state: `Update this controller to ${MIN_CONTROLLER} or later to manage updates here` };
  if (!sw.cloud_allowed) return { ...base, kind: 'off', state: 'Updates from PG Cloud are turned off on this controller' };
  const asked = s.pending?.request?.kind ? undefined : s.pending?.request; // a Reschedule / Cancel is the plan's line
  const expired = !!asked?.expired && asked.component === c; // not picked up in 30 min: no longer sent, may be asked again
  const req = asked && !asked.expired ? asked : undefined;
  const job = sw.job && sw.job.component === c && !isSchedJob(sw.job) ? sw.job : null;
  if (req && req.component === c) {
    if (job && job.id === req.id) {
      const line = jobLine(job, sw.blocked);
      if (line && !JOB_FINAL.includes(job.state)) return { ...base, kind: 'job', state: line };
    }
    if (!job || job.id !== req.id) {
      return { ...base, kind: 'job', state: sw.blocked ? `Waiting: ${sw.blocked}` : 'Requested · starts within a minute' };
    }
  }
  // A request for the other part of this site runs first: one update at a time per controller.
  const busyOther = !!req && req.component !== c;
  if (job && IN_PROGRESS.concat('staged_waiting').includes(job.state)) return { ...base, kind: 'job', state: jobLine(job, sw.blocked) };
  const failed = !!job && (job.state === 'failed' || job.state === 'refused') && now - job.at * 1000 < 86_400_000;
  const failLine = failed ? jobLine(job!, sw.blocked) : expired ? 'Request expired · try again' : '';
  if (part?.available && part.latest) {
    return { ...base, kind: 'available', state: failLine || (busyOther ? 'After the other update' : ''), canUpdate: canManage(s) && !busyOther, failed };
  }
  if (!part?.version) return { ...base, kind: 'unknown', state: c === 'os' ? 'No PG OS on this machine' : '', failed };
  return { ...base, kind: 'current', state: failed ? failLine : '', failed };
}

export type Counts = { available: number; offline: number; online: number; total: number; sitesWithUpdate: number };
export function counts(sites: UpdSite[], now = Date.now()): Counts {
  let available = 0; const withUpd = new Set<string>();
  for (const s of sites) for (const c of COMPONENTS) if (rowFor(s, c, now).kind === 'available') { available++; withUpd.add(s.id); }
  const online = sites.filter((s) => s.online).length;
  return { available, offline: sites.length - online, online, total: sites.length, sitesWithUpdate: withUpd.size };
}

// What "Update all (n)" in a card, or "Update everything", would start: only rows with an Update button.
export function updatable(sites: UpdSite[], c: UpdComponent, now = Date.now()): { site_id: string; component: UpdComponent }[] {
  return sites.filter((s) => rowFor(s, c, now).canUpdate).map((s) => ({ site_id: s.id, component: c }));
}

// Whether the page should look again soon (something is on its way).
export const busy = (sites: UpdSite[]) => sites.some((s) => (!!s.pending?.request && !s.pending.request.expired && !s.pending.request.late) || !!s.pending?.desired
  || (!!s.software?.job && !JOB_FINAL.includes(s.software.job.state)));

// ---- UPD-SCHED S3: the window and the planned update

// A Reschedule / Cancel job. A job stored before UPD-SCHED has no kind: an install.
export const isSchedJob = (j: SoftwareJob) => j.kind === 'reschedule' || j.kind === 'skip';

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Day = (typeof DAYS)[number];
export const DAY_LABEL: Record<Day, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
export const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const DAYS_RE = /^(mon|tue|wed|thu|fri|sat|sun)(,(mon|tue|wed|thu|fri|sat|sun)){0,6}$/;

// "tue,wed" → ['tue','wed'] ("" = every day). Anything else → null.
export function daysOf(s: string): Day[] | null {
  if (s === '') return [...DAYS];
  if (s.length > 27 || !DAYS_RE.test(s)) return null;
  const out = DAYS.filter((d) => s.split(',').includes(d));
  return out.length === s.split(',').length ? out : null; // a day named twice is not a window
}
// The days as the controller stores them: Monday first, all seven = "".
export const daysString = (days: Day[]): string => (DAYS.every((d) => days.includes(d)) ? '' : DAYS.filter((d) => days.includes(d)).join(','));

export const canPlan = (s: UpdSite) => s.role === 'owner';
// The controller plans updates and reads window / Reschedule / Cancel (UPD-SCHED, 0.1.130+).
export const plansUpdates = (sw: Software | null): boolean => typeof sw?.window?.days === 'string'; // Reschedule, Cancel and the window: the owner only

// "Tue, Wed · 02:00–04:00", "Every day · 02:00–05:00"; '' when the controller reports no window.
export function windowText(sw: Software | null): string {
  const w = sw?.window;
  if (!w || typeof w.days !== 'string' || !w.start || !w.end) return '';
  if (!w.enabled) return 'Off';
  const days = daysOf(w.days);
  const d = !days ? '' : days.length === 7 ? 'Every day' : days.map((x) => DAY_LABEL[x]).join(', ');
  return `${d} · ${w.start}–${w.end}`;
}

const tzOr = (tz: string) => tz || 'UTC';
function partsIn(t: number, tz: string): Record<string, string> {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tzOr(tz), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
  return Object.fromEntries(f.formatToParts(new Date(t * 1000)).map((p) => [p.type, p.value]));
}
// "Tue 15 Dec 02:00" in the site's time zone (UTC when the controller does not say).
export function siteTime(t: number, tz: string): string {
  const p = partsIn(t, tz);
  const mon = new Intl.DateTimeFormat('en-GB', { timeZone: tzOr(tz), month: 'short' }).format(new Date(t * 1000));
  return `${p.weekday} ${Number(p.day)} ${mon} ${p.hour}:${p.minute}${tz ? '' : ' UTC'}`;
}
// The value of a date/time picker in the site's time zone: "2026-12-15T02:00".
export function siteInput(t: number, tz: string): string {
  const p = partsIn(t, tz);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
// A picker value in the site's time zone → unix seconds. null: not a time, or one the clock skips (DST) there.
export function fromSiteInput(v: string, tz: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(v);
  if (!m) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000;
  let t = wall;
  for (let i = 0; i < 3; i++) { // the zone's offset at that moment (again near a clock change)
    const p = partsIn(t, tz);
    t += wall - Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) / 1000;
  }
  return siteInput(t, tz) === v ? t : null; // also rejects 2026-02-31 and 25:00
}

// The earliest time Reschedule may pick: the plan's own minimum, and never under 2 minutes from now (it must reach the
// controller first; requestSchedule checks the same). Rounded up to a whole minute, as the picker shows minutes.
export const MOVE_LEAD_S = 120;
export const earliestMove = (p: SoftwareSchedule, nowMs = Date.now()): number => Math.ceil(Math.max(p.min, Math.floor(nowMs / 1000) + MOVE_LEAD_S) / 60) * 60;

// The plan's line: "0.1.130 · Planned: Tue 15 Dec 02:00", with why it moved, a hold, or the reminder for PG OS.
export type PlanView = { text: string; note: string; tone: 'normal' | 'held' | 'moved'; canMove: boolean; canSkip: boolean; sending: string; refused: string };
export function planView(s: UpdSite, now = Date.now()): PlanView | null {
  const sw = s.software, p = sw?.schedule;
  if (!s.online || !sw || !p || !sw.cloud_allowed || sw.window?.days == null) return null;
  const tz = sw.window?.tz ?? '';
  const when = siteTime(p.at, tz);
  const req = s.pending?.request;
  const sending = req?.kind && !req.expired && !req.late && req.version === p.version
    ? (req.kind === 'skip' ? 'Skipping…' : `Moving to ${siteTime(req.reschedule_at ?? 0, tz)}…`) : '';
  const job = sw.job && isSchedJob(sw.job) && sw.job.version === p.version && now - sw.job.at * 1000 < 3_600_000 ? sw.job : null;
  const refused = req?.late && req.version === p.version ? 'Not changed: that time passed before the controller got it. Pick a later time.'
    : job && job.state === 'refused' && !sending ? `Not changed: ${job.message || 'the controller did not accept it'}` : '';
  if (p.held) return { text: `${p.version} · Paused by PowerGuardian`, note: 'PowerGuardian paused this release. It is planned again once the rollout continues.', tone: 'held', canMove: false, canSkip: false, sending, refused };
  const phase = p.phase_from ? ` · comes from ${siteTime(p.phase_from, tz)}` : '';
  const text = p.os ? `PG OS ${p.version} · Reminder: ${when}` : `${p.version} · Planned: ${when}${phase}`;
  const note = [
    p.os ? 'Restarts the machine, so it never installs by itself: install it when it suits you.' : '',
    p.moved_reason ? `Moved: ${p.moved_reason}.` : '',
    p.by === 'cloud' ? 'Rescheduled from PG Cloud.' : p.by === 'local' ? 'Rescheduled on the controller.' : '',
    p.security ? 'Security fix: can be moved by up to 72 hours, not skipped.' : '',
  ].filter(Boolean).join(' ');
  const mine = canPlan(s) && !sending;
  return { text, note, tone: p.moved_reason ? 'moved' : 'normal', canMove: mine && p.max > p.min, canSkip: mine && !p.security, sending, refused };
}
