import { rolloutView, type RolloutView } from '@/app/lib/rollout';
import { CARD, Kpi, PageHeader, Section, Status } from '../ui';
import RolloutControls from './RolloutControls';

// Roy's view of the staged stable rollout (planning/stage-1/DESIGN.md §8): where it is, whether it is paused, who did not
// come back. Admin only (app/admin/layout.tsx). The numbers are the controllers that reported; an older controller
// without the rollout report is not in them.
const when = (s: number) => new Date(s * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Amsterdam' });
const BAD: Record<'failed' | 'not_back', string> = { failed: 'failed or went back', not_back: 'did not come back' };

function statusLine(v: RolloutView): { tone: 'ok' | 'warn' | 'bad' | 'idle'; text: string } {
  const h = v.hold?.version === v.version ? v.hold : null;
  if (h?.held) return { tone: 'bad', text: `Paused since ${when(h.since)} — ${h.reason || 'paused'} (${h.by === 'auto' ? 'automatic' : 'by you'})` };
  if (!v.release) return { tone: 'warn', text: 'The signed release information could not be read or checked. Nothing is counted as a release until it can.' };
  if (v.release.mode === 'immediate') return { tone: 'ok', text: 'Not staged: everyone may install it now.' };
  const p = v.phase;
  if (!p || p.index === 0) return { tone: 'idle', text: `Not started: the first phase opens ${when(v.release.phases[0].at + (h?.delay_s ?? 0))}.` };
  if (p.index === p.of) return { tone: 'ok', text: `Running — last phase (${p.pct} %), everyone can have it.` };
  return { tone: 'ok', text: `Running — phase ${p.index} of ${p.of} (${p.pct} %), everyone from ${when(v.everyoneAt)}` };
}

export default async function RolloutPage() {
  const v = await rolloutView();
  const t = v.tally;
  const line = statusLine(v);
  const failed = t.failed + t.notBack;
  return (
    <div className="space-y-4">
      <PageHeader
        title="Stable rollout"
        sub={v.version ? <>{v.version}{v.release ? <> · published {when(v.release.published)} · Urgent: {v.release.urgent ? 'yes' : 'no'}</> : ''}</> : 'No staged stable release known yet.'}
      />
      {v.version && (
        <>
          <div className={`${CARD} space-y-3 p-4`} id="rollout-status">
            <Status tone={line.tone}>{line.text}</Status>
            {v.release?.mode !== 'immediate' && <RolloutControls version={v.version} held={!!(v.hold?.version === v.version && v.hold.held)} />}
            {v.hold && !v.hold.file && (
              <p className="text-xs text-amber-300">The update server was not told (no hold token set yet): only controllers that are connected to the cloud get the pause.</p>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Kpi label="Tried it" value={t.tried} sub="installing or on the new version" />
            <Kpi label="On the new version" value={t.succeeded} sub="stayed up for 5 minutes" tone={t.succeeded ? 'ok' : undefined} />
            <Kpi label="Did not come back" value={failed} sub={t.tried ? `${Math.round((failed * 1000) / t.tried) / 10} % of those who tried` : 'none tried yet'} tone={failed ? 'bad' : undefined} />
            <Kpi label="Waiting" value={t.waiting + t.held + t.eligible} sub={`${t.waiting} not yet · ${t.held} held · ${t.eligible} ready`} />
          </div>
          <Section title="Failed or not back">
            {t.bad.length === 0 ? (
              <p className="px-4 py-6 text-sm text-zinc-500" id="rollout-bad-none">None.</p>
            ) : (
              <ul className="divide-y divide-zinc-800/70" id="rollout-bad">
                {t.bad.map((b, i) => (
                  <li key={i} className="flex flex-wrap items-baseline justify-between gap-x-3 px-4 py-3 text-sm">
                    <span className="font-medium text-white">{b.site || 'Unnamed site'}</span>
                    <span className="text-zinc-400">{BAD[b.why]} · {when(b.since)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          {v.truncated && <p className="text-xs text-amber-300">More controllers reported than are counted here.</p>}
        </>
      )}
    </div>
  );
}
