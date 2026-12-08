'use client';

// Pause / Resume of the staged stable rollout. A passed step-up is needed (the same inline confirmation as for an update);
// after it the press is sent again. Nothing happens on its own: the page reloads only after the server said yes.
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import StepUp from '@/app/account/components/StepUp';
import { postJson } from '@/app/lib/webauthn-client';
import { BTN, BTN_DANGER, BTN_PRIMARY } from '../ui';

export default function RolloutControls({ version, held }: { version: string; held: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [asking, setAsking] = useState(false);
  const action = held ? 'resume' : 'pause';

  const send = async () => {
    setBusy(true); setError('');
    const r = await postJson('/api/admin/rollout', { action, version });
    setBusy(false);
    if (r.ok) { setAsking(false); router.refresh(); return; }
    if (r.status === 403 && r.data.error === 'step_up') { setAsking(true); return; }
    setAsking(false);
    setError(String(r.data.message ?? 'That did not work. Try again.'));
  };

  return (
    <div className="space-y-3" id="rollout-controls">
      {!asking && (
        <div className="flex flex-wrap items-center gap-3">
          {held
            ? <button id="rollout-resume" onClick={send} disabled={busy} className={BTN_PRIMARY}>{busy ? 'One moment…' : 'Resume'}</button>
            : <button id="rollout-pause" onClick={send} disabled={busy} className={BTN_DANGER}>{busy ? 'One moment…' : 'Pause'}</button>}
          <span className="text-xs text-zinc-500">{held ? 'The phases continue, shifted by the length of the pause.' : 'No controller installs it by itself until you resume.'}</span>
        </div>
      )}
      {asking && <StepUp what={held ? 'to resume the rollout' : 'to pause the rollout'} onDone={send} onCancel={() => setAsking(false)} />}
      {error && <p className="text-sm text-red-400" role="alert" id="rollout-error">{error}</p>}
      {asking && <button onClick={() => setAsking(false)} className={BTN}>Cancel</button>}
    </div>
  );
}
