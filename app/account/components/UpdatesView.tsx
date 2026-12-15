'use client';

// CLOUD-UPD V1: the Updates tab (approved design: "Updates per software" + "Updates per device"). Our own look, the
// account page's styles. Everything happens inline in the row: Update → a confirmation in the row ("Confirm with
// passkey", the account's step-up), Channel · Auto → a small panel in the row. No modal, no toast. A viewer sees all of
// it and changes nothing. Works at phone width (columns become lines).
// The parts below are plain functions called inline (not components), so a refresh never remounts an open step-up.
// UPD-SCHED S3: the planned update shows in its row (time in the site's time zone) with Reschedule / Cancel update /
// Install now, and the window is set in the Channel panel, for this site or the same for all sites (owner only).
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { cancelled, confirmWithPasskey, passkeySupported, postJson } from '@/app/lib/webauthn-client';
import {
  CHANNELS, CHANNEL_HINT, CHANNEL_LABEL, COMPONENT_LABEL, DAYS, DAY_LABEL, busy, earliestMove, canManage, canPlan, counts, daysOf, daysString, fromSiteInput,
  lastSeen, planView, plansUpdates, rowFor, settingsOf, siteInput, updatable, windowText,
  type Day, type Row, type UpdChannel, type UpdComponent, type UpdSite,
} from '@/app/lib/updates-view';
import StepUp, { type Need } from './StepUp';

const MAX_ITEMS = 20; // the install route's limit per confirmation
import { ghostBtn } from './ui';

type Item = { site_id: string; component: UpdComponent };
type Resp = { ok: boolean; status: number; data: Record<string, unknown> };
type Panel = { kind: 'confirm'; key: string; items: Item[]; title: string; text: string } | { kind: 'settings' | 'move' | 'skip'; key: string; site: string };
type WinDraft = { site: string; days: Day[]; start: string; end: string };

const primary = 'inline-flex min-h-[40px] items-center justify-center whitespace-nowrap rounded-lg bg-[#00C66F] px-3.5 text-[13px] font-semibold text-black transition-colors hover:bg-[#00b564] disabled:opacity-50';
const card = 'rounded-[14px] border border-white/10 bg-zinc-900/60 px-4';
const DOT: Record<string, string> = { on: 'bg-[#00C66F]', off: 'bg-zinc-600' };

// A change the server may want a fresh confirmation for (403 step_up): a passkey first when this account has one, else
// (or when that is cancelled) the inline StepUp with codes. Then the change is sent again.
function useGuarded() {
  const [step, setStep] = useState<{ need: Need; retry: () => void; what: string; error: string } | null>(null);
  const run = useCallback(async (call: () => Promise<Resp>, done: (r: Resp) => void, what: string, fail: (m: string) => void) => {
    const r = await call();
    if (!(r.status === 403 && r.data.error === 'step_up')) { done(r); return; }
    const s = await postJson('/api/account/step-up', { action: 'start' });
    if (!s.ok) { fail(String(s.data.message ?? 'Something went wrong. Try again.')); return; }
    const need = s.data as unknown as Need;
    let error = '';
    if (need.need === 'second' && need.passkey && passkeySupported()) {
      try {
        const credential = await confirmWithPasskey();
        if (credential && (await postJson('/api/account/step-up', { action: 'verify', credential })).ok) { done(await call()); return; }
        error = 'That passkey did not work. Try it again, or use a code.';
      } catch (e) {
        if (!cancelled(e)) error = 'That passkey did not work. Try it again, or use a code.';
      }
    }
    // one next step: the confirmation form (passkey again, or a code), with the passkey's error inside it
    setStep({ need, what, error, retry: async () => { setStep(null); done(await call()); } });
  }, []);
  const view = (onCancel: () => void) => step && (
    <StepUp initial={step.need} initialError={step.error} what={step.what} onDone={step.retry} onCancel={() => { setStep(null); onCancel(); }} />
  );
  return { run, view, stepping: !!step, clear: () => setStep(null) };
}

function Chip({ active, onClick, children, id }: { active: boolean; onClick: () => void; children: ReactNode; id?: string }) {
  return (
    <button type="button" id={id} onClick={onClick} aria-pressed={active}
      className={`min-h-[36px] rounded-full border border-white/15 px-3 text-xs transition-colors ${active ? 'bg-white/10 text-white' : 'text-white/55 hover:text-white/80'}`}>
      {children}
    </button>
  );
}
function ChipSelect<T extends string>({ label, value, options, onChange, id }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void; id: string }) {
  const active = value !== options[0][0];
  return (
    <label className={`relative inline-flex min-h-[36px] items-center rounded-full border border-white/15 px-3 text-xs ${active ? 'bg-white/10 text-white' : 'text-white/55'}`}>
      <span>{label}: {options.find((o) => o[0] === value)?.[1]}</span>
      <select id={id} aria-label={label} value={value} onChange={(e) => onChange(e.target.value as T)} className="absolute inset-0 cursor-pointer opacity-0">
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );
}

function Dot({ online }: { online: boolean }) {
  return <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${DOT[online ? 'on' : 'off']}`} />;
}

const stateTone = (r: Row) => (r.failed ? 'text-red-400' : r.kind === 'job' ? 'text-amber-300' : 'text-white/45');

export default function UpdatesView({ initial, now: now0, passkey }: { initial: UpdSite[]; now: number; passkey: boolean }) {
  const [sites, setSites] = useState(initial);
  const [now, setNow] = useState(now0);
  const [view, setView] = useState<'software' | 'device'>('software');
  const [quick, setQuick] = useState<'all' | 'available' | 'offline'>('all');
  const [chan, setChan] = useState<'any' | UpdChannel>('any');
  const [auto, setAuto] = useState<'any' | 'on' | 'off'>('any');
  const [siteF, setSiteF] = useState<string>('all');
  const [devF, setDevF] = useState<'all' | 'controllers' | 'connectors' | 'available' | 'offline'>('all');
  const [panel, setPanel] = useState<Panel | null>(null);
  const [msg, setMsg] = useState<{ key: string; text: string; bad: boolean } | null>(null);
  const [working, setWorking] = useState(false);
  const [win, setWin] = useState<WinDraft | null>(null);
  const [moveTo, setMoveTo] = useState('');
  const guarded = useGuarded();
  const confirmLabel = passkey ? 'Confirm with passkey' : 'Confirm';

  const refresh = useCallback(async () => {
    try {
      const r = await fetch('/api/account/updates', { headers: { accept: 'application/json' }, cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json() as { sites: UpdSite[]; now: number };
      setSites(d.sites); setNow(d.now);
    } catch { /* next round */ }
  }, []);
  const isBusy = busy(sites);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    timer.current = setTimeout(refresh, isBusy ? 10_000 : 60_000);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [sites, isBusy, refresh]);

  const c = counts(sites, now);
  const allCtl = updatable(sites, 'controller', now).slice(0, MAX_ITEMS);
  const osAvail = updatable(sites, 'os', now).length;

  const visible = useMemo(() => sites.filter((s) => {
    if (siteF !== 'all' && s.id !== siteF) return false;
    const set = settingsOf(s);
    if (chan !== 'any' && set.channel !== chan) return false;
    if (auto !== 'any' && (!s.software || set.auto !== (auto === 'on'))) return false;
    if (quick === 'offline' && s.online) return false;
    return true;
  }), [sites, siteF, chan, auto, quick]);

  const close = () => { setPanel(null); guarded.clear(); };
  const openConfirm = (key: string, items: Item[], title: string, text: string) => { guarded.clear(); setMsg(null); setPanel({ kind: 'confirm', key, items, title, text }); };

  async function install(p: Extract<Panel, { kind: 'confirm' }>) {
    setWorking(true); setMsg(null);
    await guarded.run(() => postJson('/api/account/updates/install', { items: p.items }), (r) => {
      setWorking(false);
      if (!r.ok) { setMsg({ key: p.key, text: String(r.data.message ?? 'That did not work. Try again.'), bad: true }); return; }
      const results = (r.data.results ?? []) as { site_id: string; ok: boolean; message?: string }[];
      const bad = results.filter((x) => !x.ok);
      setPanel(null);
      if (bad.length) {
        const name = (id: string) => sites.find((s) => s.id === id)?.name ?? 'A site';
        setMsg({ key: p.key, text: `${results.length - bad.length} started · ${bad.map((b) => `${name(b.site_id)}: ${b.message ?? 'not started'}`).join(' · ')}`, bad: true });
      }
      refresh();
    }, p.items.length > 1 ? `to start ${p.items.length} updates` : 'to start this update', (m) => { setWorking(false); setMsg({ key: p.key, text: m, bad: true }); });
    setWorking(false);
  }

  async function saveSettings(s: UpdSite, key: string, change: { channel?: UpdChannel; auto_update?: boolean }) {
    setWorking(true); setMsg(null);
    await guarded.run(() => postJson('/api/account/updates/settings', { site_id: s.id, ...change }), (r) => {
      setWorking(false);
      if (!r.ok) { setMsg({ key, text: String(r.data.message ?? 'That did not work. Try again.'), bad: true }); return; }
      setSites((all) => all.map((x) => (x.id === s.id ? { ...x, pending: (r.data.pending as UpdSite['pending']) ?? x.pending } : x)));
      setMsg({ key, text: 'Sent · the controller applies it within a minute', bad: false });
    }, 'to change the update settings', (m) => { setWorking(false); setMsg({ key, text: m, bad: true }); });
    setWorking(false);
  }

  // UPD-SCHED S3: Reschedule / Cancel (one site) and the window (one site, or the same for all sites).
  const plannable = sites.filter((x) => canPlan(x) && x.online && plansUpdates(x.software) && !!x.software?.cloud_allowed);
  const patchPending = (id: string, pending: unknown) => setSites((all) => all.map((x) => (x.id === id ? { ...x, pending: (pending as UpdSite['pending']) ?? x.pending } : x)));
  async function sendSchedule(key: string, body: Record<string, unknown>, what: string, ok: (r: Resp) => void) {
    setWorking(true); setMsg(null);
    await guarded.run(() => postJson('/api/account/updates/schedule', body), (r) => {
      setWorking(false);
      if (!r.ok) { setMsg({ key, text: String(r.data.message ?? 'That did not work. Try again.'), bad: true }); return; }
      ok(r);
    }, what, (m) => { setWorking(false); setMsg({ key, text: m, bad: true }); });
    setWorking(false);
  }
  function saveWindow(key: string, w: WinDraft, ids: string[]) {
    const body = { action: 'window', site_ids: ids, days: daysString(w.days), start: w.start, end: w.end };
    sendSchedule(key, body, ids.length > 1 ? `to set the window on ${ids.length} sites` : 'to change the update window', (r) => {
      const results = (r.data.results ?? []) as { site_id: string; ok: boolean; message?: string; pending?: unknown }[];
      for (const x of results) if (x.ok) patchPending(x.site_id, x.pending);
      const bad = results.filter((x) => !x.ok);
      const name = (id: string) => sites.find((x) => x.id === id)?.name ?? 'A site';
      setMsg(bad.length
        ? { key, text: `${results.length - bad.length} sent · ${bad.map((b) => `${name(b.site_id)}: ${b.message ?? 'not sent'}`).join(' · ')}`, bad: true }
        : { key, text: `Sent${ids.length > 1 ? ` to ${ids.length} sites` : ''} · the controller applies it within a minute`, bad: false });
    });
  }
  function changePlan(key: string, s: UpdSite, body: Record<string, unknown>, what: string) {
    sendSchedule(key, { site_id: s.id, version: s.software?.schedule?.version, ...body }, what, (r) => {
      patchPending(s.id, r.data.pending); setPanel(null);
      setMsg({ key, text: 'Sent · the controller applies it within a minute', bad: false });
    });
  }

  const inlineMsg = (key: string) => msg?.key === key && (
    <p className={`upd-msg text-xs ${msg.bad ? 'text-red-400' : 'text-[#00C66F]'}`} role={msg.bad ? 'alert' : 'status'}>{msg.text}</p>
  );

  function ConfirmBox({ p }: { p: Extract<Panel, { kind: 'confirm' }> }) {
    return (
      <div className="upd-confirm space-y-2.5 rounded-xl border border-white/10 bg-black/30 p-3.5">
        <p className="font-semibold text-white">{p.title}</p>
        <p className="text-[13px] text-white/55">{p.text}</p>
        {guarded.stepping ? guarded.view(close) : (
          <div className="flex flex-wrap gap-2">
            <button type="button" className={`${ghostBtn} upd-cancel`} onClick={close} disabled={working}>Cancel</button>
            <button type="button" className={`${primary} upd-go min-h-[44px] px-4`} onClick={() => install(p)} disabled={working}>{working ? 'Checking…' : confirmLabel}</button>
          </div>
        )}
      </div>
    );
  }

  function SettingsBox({ s, k }: { s: UpdSite; k: string }) {
    const set = settingsOf(s);
    const offered = s.software?.channels ?? [];
    return (
      <div className="upd-settings space-y-2.5 rounded-xl border border-white/10 bg-black/30 p-3.5">
        <p className="font-semibold text-white">{s.name} · release channel</p>
        <fieldset className="space-y-2" disabled={working || guarded.stepping}>
          <legend className="sr-only">Release channel</legend>
          {CHANNELS.map((ch) => (
            <label key={ch} className={`flex items-start gap-2.5 ${offered.includes(ch) ? 'cursor-pointer' : 'opacity-40'}`}>
              <input type="radio" name={`ch-${k}`} value={ch} checked={set.channel === ch} disabled={!offered.includes(ch)}
                onChange={() => saveSettings(s, k, { channel: ch })} className="mt-1 accent-[#00C66F]" />
              <span><b className="font-semibold text-white">{CHANNEL_LABEL[ch]}</b> <span className="text-xs text-white/50">· {CHANNEL_HINT[ch]}</span></span>
            </label>
          ))}
          <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-white/[0.06] pt-2.5">
            <span>Update automatically<br /><span className="text-xs text-white/50">In the controller&apos;s maintenance window</span></span>
            <input type="checkbox" role="switch" className="upd-auto h-5 w-9 accent-[#00C66F]" checked={set.auto}
              onChange={(e) => saveSettings(s, k, { auto_update: e.target.checked })} />
          </label>
        </fieldset>
        {WindowBox({ s, k })}
        {guarded.stepping && guarded.view(() => {})}
        {inlineMsg(k)}
        <button type="button" className={`${ghostBtn} upd-done`} onClick={close}>Done</button>
      </div>
    );
  }

  function WindowBox({ s, k }: { s: UpdSite; k: string }) {
    const sw = s.software;
    if (!plansUpdates(sw) || !sw?.window) return null;
    const tz = sw.window.tz || 'UTC';
    if (!canPlan(s)) return <p className="upd-window border-t border-white/[0.06] pt-2.5 text-[13px] text-white/50">Update window <b className="font-medium text-white">{windowText(sw)}</b> · {tz} · only the owner changes it</p>;
    const w = win?.site === s.id ? win : null;
    if (!w) return null;
    const set = (p: Partial<WinDraft>) => setWin({ ...w, ...p });
    const valid = w.days.length > 0 && !!w.start && !!w.end && w.start !== w.end;
    const others = plannable.filter((x) => x.id !== s.id);
    return (
      <fieldset className="upd-window space-y-2 border-t border-white/[0.06] pt-2.5" disabled={working || guarded.stepping}>
        <legend className="text-white">Update window <span className="text-xs text-white/50">· site time ({tz}) · planned updates install inside it</span></legend>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Days">
          {DAYS.map((d) => (
            <Chip key={d} active={w.days.includes(d)} onClick={() => set({ days: w.days.includes(d) ? w.days.filter((x) => x !== d) : [...w.days, d] })}>{DAY_LABEL[d]}</Chip>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-white/70">
          <label className="flex items-center gap-1.5">From <input type="time" className="upd-win-start rounded-md border border-white/15 bg-black/30 px-2 py-1 text-white" value={w.start} onChange={(e) => set({ start: e.target.value })} /></label>
          <label className="flex items-center gap-1.5">to <input type="time" className="upd-win-end rounded-md border border-white/15 bg-black/30 px-2 py-1 text-white" value={w.end} onChange={(e) => set({ end: e.target.value })} /></label>
        </div>
        {!valid && <p className="text-xs text-amber-300">Pick at least one day, and a start and an end time that differ.</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={`${primary} upd-win-save`} disabled={!valid} onClick={() => saveWindow(k, w, [s.id])}>Save window</button>
          {others.length > 0 && (
            <button type="button" className={`${ghostBtn} upd-win-all`} disabled={!valid} onClick={() => saveWindow(k, w, [s.id, ...others.map((x) => x.id)].slice(0, MAX_ITEMS))}>
              Same window for all sites ({Math.min(others.length + 1, MAX_ITEMS)})
            </button>
          )}
        </div>
      </fieldset>
    );
  }

  function PlanBox({ s, comp, k, r, onInstall }: { s: UpdSite; comp: UpdComponent; k: string; r: Row; onInstall: () => void }) {
    const v = planView(s, now);
    const p = s.software?.schedule;
    if (!v || !p || (p.os ? 'os' : 'controller') !== comp) return null;
    const tz = s.software?.window?.tz ?? '';
    const open = panel?.key === k && (panel.kind === 'move' || panel.kind === 'skip') ? panel.kind : null;
    const pick = fromSiteInput(moveTo, tz);
    const minAt = earliestMove(p);
    const inRange = pick !== null && pick >= minAt && pick <= p.max;
    return (
      <div className="upd-plan space-y-1.5">
        <span className={`upd-plan-line block text-xs ${v.tone === 'held' ? 'text-amber-300' : 'text-white/70'}`}>{v.text}</span>
        {v.note && <span className="upd-plan-note block text-xs text-white/45">{v.note}</span>}
        {v.sending && <span className="upd-plan-sending block text-xs text-amber-300">{v.sending}</span>}
        {v.refused && <span className="upd-plan-refused block text-xs text-red-400">{v.refused}</span>}
        {(v.canMove || v.canSkip || r.canUpdate) && !open && (
          <div className="flex flex-wrap gap-2 pt-0.5">
            {v.canMove && <button type="button" className={`${ghostBtn} upd-move`} onClick={() => { guarded.clear(); setMsg(null); setMoveTo(siteInput(Math.max(p.at, earliestMove(p)), tz)); setPanel({ kind: 'move', key: k, site: s.id }); }}>Reschedule</button>}
            {v.canSkip && <button type="button" className={`${ghostBtn} upd-skip`} onClick={() => { guarded.clear(); setMsg(null); setPanel({ kind: 'skip', key: k, site: s.id }); }}>Cancel update</button>}
            {r.canUpdate && <button type="button" className={`${ghostBtn} upd-now`} onClick={onInstall}>Install now</button>}
          </div>
        )}
        {open === 'move' && (
          <div className="upd-move-box space-y-2 rounded-xl border border-white/10 bg-black/30 p-3.5">
            <label className="block text-[13px] text-white/70">Install {p.version} at <span className="text-xs text-white/45">(site time, {tz || 'UTC'})</span>
              <input type="datetime-local" className="upd-move-at mt-1 block rounded-md border border-white/15 bg-black/30 px-2 py-1 text-white" value={moveTo}
                min={siteInput(minAt, tz)} max={siteInput(p.max, tz)} onChange={(e) => setMoveTo(e.target.value)} disabled={working || guarded.stepping} />
            </label>
            <p className="text-xs text-white/45">Latest: {siteInput(p.max, tz).replace('T', ' ')}{p.security ? ' · a security fix moves by up to 72 hours' : ' · up to 30 days after it was first planned'}</p>
            {guarded.stepping ? guarded.view(close) : (
              <div className="flex flex-wrap gap-2">
                <button type="button" className={`${ghostBtn} upd-cancel`} onClick={close} disabled={working}>Close</button>
                <button type="button" className={`${primary} upd-move-go`} disabled={working || !inRange}
                  onClick={() => pick !== null && changePlan(k, s, { action: 'reschedule', at: pick }, 'to reschedule this update')}>{working ? 'Checking…' : 'Reschedule'}</button>
              </div>
            )}
            {moveTo && !inRange && <p className="text-xs text-amber-300">Pick a time between {siteInput(minAt, tz).replace('T', ' ')} and {siteInput(p.max, tz).replace('T', ' ')}.</p>}
          </div>
        )}
        {open === 'skip' && (
          <div className="upd-skip-box space-y-2 rounded-xl border border-white/10 bg-black/30 p-3.5">
            <p className="text-[13px] text-white/70">Skip {p.version}? It will not install by itself; the next version is planned again. You can still install it by hand.</p>
            {guarded.stepping ? guarded.view(close) : (
              <div className="flex flex-wrap gap-2">
                <button type="button" className={`${ghostBtn} upd-cancel`} onClick={close} disabled={working}>Keep it</button>
                <button type="button" className={`${primary} upd-skip-go`} disabled={working} onClick={() => changePlan(k, s, { action: 'skip' }, 'to skip this update')}>{working ? 'Checking…' : `Skip ${p.version}`}</button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  function ChannelAuto({ s, k }: { s: UpdSite; k: string }) {
    if (!s.software) return null;
    const set = settingsOf(s);
    const wt = windowText(s.software);
    const text = <>Channel <b className="font-medium text-white">{set.channel ? CHANNEL_LABEL[set.channel] : '—'}</b> · Auto <b className="font-medium text-white">{set.auto ? 'On' : 'Off'}</b>{wt && <> · Window <b className="upd-window-text font-medium text-white">{wt}</b></>}{set.sending && <span className="text-white/40"> · sending</span>}</>;
    if (!canManage(s) || !s.online || !s.software.cloud_allowed) return <span className="upd-chan text-[13px] text-white/50">{text}</span>;
    return (
      <button type="button" className="upd-chan min-h-[36px] text-left text-[13px] text-white/50 hover:text-white/80"
        aria-expanded={panel?.kind === 'settings' && panel.key === k}
        onClick={() => {
          guarded.clear(); setMsg(null);
          const w = s.software?.window;
          setWin(w && plansUpdates(s.software) ? { site: s.id, days: daysOf(w.days ?? '') ?? [...DAYS], start: w.start || '02:00', end: w.end || '04:00' } : null);
          setPanel(panel?.kind === 'settings' && panel.key === k ? null : { kind: 'settings', key: k, site: s.id });
        }}>
        {text}
      </button>
    );
  }

  function Action({ s, r, onUpdate, label }: { s: UpdSite; r: Row; onUpdate: () => void; label: string }) {
    if (r.canUpdate) return <button type="button" className={`${primary} upd-btn`} onClick={onUpdate}>{label}</button>;
    if (r.kind === 'current') return <span className="upd-ok whitespace-nowrap rounded-full bg-[#00C66F]/10 px-2.5 py-1 text-xs text-[#00C66F]">Up to date</span>;
    if (r.kind === 'available' && !canManage(s)) return <span className="upd-view whitespace-nowrap text-xs text-white/40">View only</span>;
    return null;
  }

  function SoftwareRow({ s, comp }: { s: UpdSite; comp: UpdComponent }) {
    const r = rowFor(s, comp, now);
    const k = `${s.id}:${comp}`;
    const confirm = () => openConfirm(k, [{ site_id: s.id, component: comp }], `${s.name} · update ${comp === 'os' ? 'PG OS' : 'the controller'} to ${r.latest}?`,
      comp === 'os'
        ? 'The machine restarts to finish the update; it is back in a few minutes. Connectors keep their own shutdown rules meanwhile.'
        : 'The controller software restarts for about a minute. Guarding continues: the UPS keeps reporting and the shutdown rules stay active.');
    const greyed = !s.online || r.kind === 'old' || r.kind === 'off';
    return (
      <div className={`upd-row grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-b border-white/[0.06] py-3 last:border-0 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1.3fr)_minmax(0,1fr)_7.5rem] ${greyed ? 'opacity-60' : ''}`}
        data-site={s.id} data-component={comp} data-kind={r.kind}>
        <div className="min-w-0">
          <span className="flex items-center gap-2"><Dot online={s.online} /><b className="upd-name truncate font-semibold text-white">{s.name}</b></span>
          {r.version && <span className="upd-ver block text-xs text-white/50">{r.version}</span>}
          {r.state && <span className={`upd-state block text-xs ${stateTone(r)}`}>{r.state}</span>}
          {PlanBox({ s, comp, k, r, onInstall: confirm })}
        </div>
        <div className="order-3 col-span-2 md:order-none md:col-span-1">{ChannelAuto({ s, k })}</div>
        <span className="upd-seen hidden text-xs text-white/45 md:block">{lastSeen(s, now)}</span>
        <div className="order-2 justify-self-end md:order-none">{Action({ s, r, onUpdate: confirm, label: 'Update' })}</div>
        {(panel?.key === k || msg?.key === k) && (
          <div className="order-4 col-span-2 space-y-2 pt-1 md:col-span-4">
            {panel?.kind === 'confirm' && panel.key === k && ConfirmBox({ p: panel })}
            {panel?.kind === 'settings' && panel.key === k && SettingsBox({ s, k })}
            {!(panel?.kind === 'settings' && panel.key === k) && inlineMsg(k)}
          </div>
        )}
      </div>
    );
  }

  function SoftwareCard({ comp }: { comp: UpdComponent }) {
    const rows = visible.filter((s) => quick !== 'available' || rowFor(s, comp, now).kind === 'available');
    const all = updatable(rows, comp, now).slice(0, MAX_ITEMS); // one confirmation starts at most 20; press again for the rest
    const k = `all:${comp}`;
    return (
      <section className={`${card} upd-card`} data-component={comp} aria-label={COMPONENT_LABEL[comp]}>
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-white/[0.06] py-3">
          <div className="flex flex-col"><b className="text-white">{COMPONENT_LABEL[comp]}</b>
            <span className="text-xs text-white/50">{comp === 'controller' ? 'The PowerGuardian app' : 'The whole system · restarts the machine'}</span></div>
          {comp === 'controller' && all.length > 0 && (
            <button type="button" className={`${ghostBtn} upd-all`} onClick={() => openConfirm(k, all, `Update the controller on ${all.length} ${all.length === 1 ? 'site' : 'sites'}?`,
              'Each controller restarts its software for about a minute. Guarding continues: the UPS keeps reporting and the shutdown rules stay active. One confirmation starts them all.')}>
              Update all ({all.length})
            </button>
          )}
        </div>
        {(panel?.key === k || msg?.key === k) && <div className="space-y-2 py-3">{panel?.kind === 'confirm' && panel.key === k && ConfirmBox({ p: panel })}{inlineMsg(k)}</div>}
        {rows.length === 0 ? <p className="py-4 text-sm text-white/45">Nothing here with these filters.</p> : rows.map((s) => <Fragment key={s.id}>{SoftwareRow({ s, comp })}</Fragment>)}
      </section>
    );
  }

  function DeviceRow({ s }: { s: UpdSite }) {
    const rc = rowFor(s, 'controller', now), ro = rowFor(s, 'os', now);
    const comp: UpdComponent | null = rc.canUpdate ? 'controller' : ro.canUpdate ? 'os' : null;
    const r = comp === 'os' ? ro : rc;
    const k = `dev:${s.id}`;
    const ver = [s.software?.controller.version || '', s.software?.os.version ? `PG OS ${s.software.os.version}` : ''].filter(Boolean).join(' · ');
    const label = comp === 'os' ? `Update PG OS to ${ro.latest}` : `Update to ${rc.latest}`;
    const confirm = () => comp && openConfirm(k, [{ site_id: s.id, component: comp }], `${s.name} · update ${comp === 'os' ? 'PG OS' : 'the controller'} to ${r.latest}?`,
      comp === 'os' ? 'The machine restarts to finish the update; it is back in a few minutes.'
        : 'The controller software restarts for about a minute. Guarding continues: the UPS keeps reporting and the shutdown rules stay active.');
    const state = rc.kind === 'job' || rc.failed ? rc.state : ro.kind === 'job' || ro.failed ? ro.state : rc.state;
    const tone = rc.kind === 'job' || rc.failed ? stateTone(rc) : stateTone(ro.kind === 'job' || ro.failed ? ro : rc);
    const greyed = !s.online || rc.kind === 'old' || rc.kind === 'off';
    const shown: Row = comp ? r : rc.kind === 'current' && (ro.kind === 'current' || ro.kind === 'unknown') ? rc : { ...rc, kind: rc.kind === 'current' ? 'job' : rc.kind };
    return (
      <div className={`upd-dev grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-b border-white/[0.06] py-3 last:border-0 md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_12rem] ${greyed ? 'opacity-60' : ''}`} data-site={s.id}>
        <div className="min-w-0">
          <span className="flex items-center gap-2"><Dot online={s.online} /><b className="upd-name truncate font-semibold text-white">{s.name}</b></span>
          <span className="block truncate text-xs text-white/50">Controller{s.model ? ` · ${s.model}` : ''}</span>
          <span className="block text-xs text-white/50 md:hidden">{ver}</span>
          {state && <span className={`upd-state block text-xs ${tone}`}>{state}</span>}
        </div>
        <span className="hidden text-white/50 md:block">{s.name}</span>
        <span className="hidden text-[13px] md:block">{ver || '—'}</span>
        <div className="justify-self-end">{Action({ s, r: shown, onUpdate: confirm, label })}</div>
        {(panel?.key === k || msg?.key === k) && (
          <div className="col-span-2 space-y-2 pt-1 md:col-span-4">{panel?.kind === 'confirm' && panel.key === k && ConfirmBox({ p: panel })}{inlineMsg(k)}</div>
        )}
      </div>
    );
  }

  const devRows = sites.filter((s) => devF === 'connectors' ? false : devF === 'available' ? rowFor(s, 'controller', now).kind === 'available' || rowFor(s, 'os', now).kind === 'available'
    : devF === 'offline' ? !s.online : true);
  const devAvail = sites.filter((s) => rowFor(s, 'controller', now).kind === 'available' || rowFor(s, 'os', now).kind === 'available').length;

  return (
    <div id="updates" className="space-y-[18px]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="pg-display text-4xl text-white">Updates</h1>
        <div className="grid grid-cols-2 rounded-[10px] border border-white/10 bg-zinc-900/60 p-[3px]" role="group" aria-label="View">
          {(['software', 'device'] as const).map((v) => (
            <button key={v} type="button" id={`view-${v}`} aria-pressed={view === v} onClick={() => { setView(v); close(); }}
              className={`min-h-[40px] rounded-lg px-3.5 text-[13px] ${view === v ? 'bg-white/10 text-white' : 'text-white/55'}`}>
              {v === 'software' ? 'By software' : 'By device'}
            </button>
          ))}
        </div>
      </div>

      {sites.length === 0 && <p className="text-sm text-white/50">No controllers yet. Once a controller is linked to your account it shows up here.</p>}

      {view === 'software' && sites.length > 0 && (
        <>
          {c.available > 0 && (
            <div id="upd-banner" className="space-y-3 rounded-xl border border-amber-400/35 bg-amber-400/10 px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span><b className="text-amber-300">{c.available} {c.available === 1 ? 'update' : 'updates'} available</b> <span className="text-white/70">· on {c.sitesWithUpdate} of {c.online} {c.online === 1 ? 'site' : 'sites'} online</span></span>
                {allCtl.length > 0 && (
                  <button type="button" id="upd-everything" className={`${primary} min-h-[44px] px-4`}
                    onClick={() => openConfirm('everything', allCtl, `Update the controller on ${allCtl.length} ${allCtl.length === 1 ? 'site' : 'sites'}?`,
                      `Each controller restarts its software for about a minute; guarding continues meanwhile. One confirmation starts them all.${osAvail ? ' PG OS updates restart the machine, so you start those per site below.' : ''}`)}>
                    Update everything
                  </button>
                )}
              </div>
              {(panel?.key === 'everything' || msg?.key === 'everything') && <div className="space-y-2">{panel?.kind === 'confirm' && panel.key === 'everything' && ConfirmBox({ p: panel })}{inlineMsg('everything')}</div>}
            </div>
          )}

          <div className="flex flex-wrap gap-2" id="upd-filters">
            <Chip id="f-all" active={quick === 'all'} onClick={() => setQuick('all')}>All</Chip>
            <Chip id="f-available" active={quick === 'available'} onClick={() => setQuick(quick === 'available' ? 'all' : 'available')}>Update available ({c.available})</Chip>
            <Chip id="f-offline" active={quick === 'offline'} onClick={() => setQuick(quick === 'offline' ? 'all' : 'offline')}>Offline ({c.offline})</Chip>
            <ChipSelect id="f-channel" label="Channel" value={chan} onChange={setChan} options={[['any', 'any'], ...CHANNELS.map((x) => [x, CHANNEL_LABEL[x]] as [UpdChannel, string])]} />
            <ChipSelect id="f-auto" label="Auto-update" value={auto} onChange={setAuto} options={[['any', 'any'], ['on', 'on'], ['off', 'off']]} />
            <ChipSelect id="f-site" label="Sites" value={siteF} onChange={setSiteF} options={[['all', 'all'], ...sites.map((s) => [s.id, s.name] as [string, string])]} />
          </div>

          {SoftwareCard({ comp: 'controller' })}
          {SoftwareCard({ comp: 'os' })}
        </>
      )}

      {view === 'device' && sites.length > 0 && (
        <>
          <div className="flex flex-wrap gap-2" id="dev-filters">
            <Chip active={devF === 'all'} onClick={() => setDevF('all')}>All ({sites.length})</Chip>
            <Chip active={devF === 'controllers'} onClick={() => setDevF('controllers')}>Controllers ({sites.length})</Chip>
            <Chip active={devF === 'connectors'} onClick={() => setDevF('connectors')}>Connectors (0)</Chip>
            <Chip active={devF === 'available'} onClick={() => setDevF('available')}>Update available ({devAvail})</Chip>
            <Chip active={devF === 'offline'} onClick={() => setDevF('offline')}>Offline ({c.offline})</Chip>
          </div>
          <section className={`${card} py-1`} aria-label="Devices">
            <div className="hidden grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_12rem] gap-3 border-b border-white/[0.06] py-3 text-xs uppercase tracking-[.06em] text-white/40 md:grid">
              <span>Device</span><span>Site</span><span>Version</span><span />
            </div>
            {devRows.length === 0 ? <p className="py-4 text-sm text-white/45">Nothing here with this filter.</p> : devRows.map((s) => <Fragment key={s.id}>{DeviceRow({ s })}</Fragment>)}
          </section>
          <p className="text-[13px] text-white/50">Connectors appear here with their own site, model and version, once they&apos;re adopted. An offline device stays in the list, greyed out, with &ldquo;Last seen&rdquo; in place of the button.</p>
        </>
      )}
    </div>
  );
}
