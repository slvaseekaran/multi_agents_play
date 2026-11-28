import { useEffect, useState } from 'react';
import { api } from '../api';
import type { Agent } from '../types';

interface Item { id: string; plan: { target: string; newName: string; newCwd: string; message: string } }

/** A brief Vedha wrote outside a voice turn (typed or pasted into its chat card). Same confirmation as a spoken one. */
export function Handoff({ agents }: { agents: Agent[] }) {
  const [item, setItem] = useState<Item | null>(null);
  const [target, setTarget] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (item) return;
    const t = window.setInterval(async () => {
      const r = await api<{ plans: Item[] }>('/api/vedha/pending');
      const next = r.ok ? r.data.plans[0] : null;
      if (next) { setItem(next); setTarget(next.plan.target); setText(next.plan.message); setErr(''); }
    }, 2500);
    return () => window.clearInterval(t);
  }, [item]);

  if (!item) return null;
  const dismiss = async () => { await api('/api/vedha/pending/dismiss', { id: item.id }); setItem(null); };
  const send = async () => {
    setBusy(true); setErr('');
    let id = target;
    if (id === 'new') {
      const r = await api<{ id: string; error?: string }>('/api/agents', { name: item.plan.newName.trim() || 'vedha task', cwd: item.plan.newCwd });
      if (!r.ok) { setBusy(false); return setErr(r.data.error ?? 'Could not create the agent'); }
      id = r.data.id;
    }
    const s = await api<{ error?: string }>(`/api/agents/${id}/send`, { text });
    setBusy(false);
    if (!s.ok) return setErr(s.data.error ?? 'Send failed');
    await dismiss();
  };

  return (
    <div className="vedha-modal" role="dialog">
      <div className="rec-confirm">
        <b>Vedha wants to send this brief</b>
        <div className="meta">written in Vedha's chat card · nothing is sent until you confirm</div>
        <label>agent
          <select value={target} onChange={(e) => setTarget(e.target.value)}>
            {agents.filter((a) => !a.vedha && a.control !== 'readonly').map((a) => <option key={a.id} value={a.id}>{a.name} — {a.status} ({a.id.slice(0, 8)})</option>)}
            {item.plan.newCwd && <option value="new">+ new agent{item.plan.newName ? ` “${item.plan.newName}”` : ''}</option>}
          </select>
        </label>
        <label>brief (editable)
          <textarea className="rec-text" value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        {err && <div className="dupe">{err}</div>}
        <div className="rec-actions">
          <button className="ghost" onClick={() => void dismiss()}>dismiss</button>
          <button className="on" disabled={busy || !text.trim() || !target} onClick={() => void send()}>yes, send</button>
        </div>
      </div>
    </div>
  );
}
