import { useCallback, useEffect, useRef, useState } from 'react';
import { api, url } from '../api';
import type { Agent } from '../types';
import { ago } from '../util';

interface Tr { id: string; title: string; createdAt: number; status: 'recording' | 'done'; pending: number; edited: boolean; text: string }
interface Proposal { target: string; newName: string; newCwd: string; reason: string; message: string }
interface ModelInfo { state: string; error: string }

const SEGMENT_MS = 12000;
const PREVIEW_MS = 4000;

export function Recorder({ agents, onClose, onOpenAgent }: { agents: Agent[]; onClose: () => void; onOpenAgent: (id: string) => void }) {
  const [list, setList] = useState<Tr[]>([]);
  const [model, setModel] = useState<ModelInfo>({ state: 'idle', error: '' });
  const [cur, setCur] = useState<Tr | null>(null);
  const [text, setText] = useState('');
  const [partial, setPartial] = useState('');
  const area = useRef<HTMLTextAreaElement>(null);
  const [dirty, setDirty] = useState(false);
  const [rec, setRec] = useState(false);
  const [err, setErr] = useState('');
  const [prop, setProp] = useState<(Proposal & { busy?: boolean; sendErr?: string }) | 'loading' | null>(null);
  const live = useRef<{ stream: MediaStream; rec: MediaRecorder | null; seq: number; tid: string; active: boolean; timer?: number } | null>(null);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  const refreshList = useCallback(async () => {
    const r = await api<{ items: Tr[]; model: ModelInfo }>('/api/transcripts');
    if (r.ok) { setList(r.data.items); setModel(r.data.model); }
  }, []);
  useEffect(() => { void refreshList(); }, [refreshList]);

  // poll the open transcript while audio is being recorded or transcribed
  useEffect(() => {
    if (!cur || (cur.status === 'done' && !cur.pending)) return;
    const t = setInterval(async () => {
      const r = await fetch(url(`/api/transcripts/${cur.id}`)).then((x) => x.json()).catch(() => null);
      if (!r || r.error) return;
      setModel(r.model);
      setCur((c) => (c && c.id === r.id ? { ...c, pending: r.pending, status: r.status } : c));
      if (!dirtyRef.current) setText(r.text);
      setPartial(r.partial || '');
      if (!r.pending && r.status === 'done') void refreshList();
    }, 1000);
    return () => clearInterval(t);
  }, [cur?.id, cur?.status, cur?.pending, refreshList]);

  useEffect(() => () => { // leaving the page must never leave the microphone open
    const l = live.current;
    if (l) { l.active = false; clearTimeout(l.timer); try { l.rec?.stop(); } catch { /* already stopped */ } l.stream.getTracks().forEach((t) => t.stop()); }
  }, []);

  const segment = (l: NonNullable<typeof live.current>) => {
    const mr = new MediaRecorder(l.stream, MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? { mimeType: 'audio/webm;codecs=opus' } : undefined);
    const parts: Blob[] = [];
    const seq = l.seq++;
    mr.ondataavailable = (e) => {
      if (!e.data.size) return;
      parts.push(e.data);
      // live preview: everything of this segment so far (the first piece carries the container header)
      if (mr.state === 'recording') void fetch(url(`/api/transcripts/${l.tid}/partial?seq=${seq}`), { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: new Blob(parts) });
    };
    mr.onstop = () => {
      if (parts.length) void fetch(url(`/api/transcripts/${l.tid}/chunk?seq=${seq}`), { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: new Blob(parts) });
      if (l.active) segment(l);
    };
    l.rec = mr;
    mr.start(PREVIEW_MS);
    l.timer = window.setTimeout(() => { if (mr.state === 'recording') mr.stop(); }, SEGMENT_MS);
  };

  const start = async () => {
    setErr('');
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch (e) { return setErr(`Microphone not available: ${(e as Error).message}. Allow microphone access for the app in Windows settings.`); }
    const r = await api<Tr>('/api/transcripts', {});
    if (!r.ok) { stream.getTracks().forEach((t) => t.stop()); return setErr('Could not create the transcript'); }
    setCur(r.data); setText(''); setPartial(''); setDirty(false); setProp(null);
    const l = { stream, rec: null, seq: 0, tid: r.data.id, active: true };
    live.current = l; setRec(true); segment(l);
  };

  const stop = async () => {
    const l = live.current; if (!l) return;
    l.active = false; clearTimeout(l.timer);
    if (l.rec && l.rec.state === 'recording') l.rec.stop();
    l.stream.getTracks().forEach((t) => t.stop());
    live.current = null; setRec(false); setPartial('');
    await new Promise((r) => setTimeout(r, 400)); // let the last segment upload
    const r = await api<Tr>(`/api/transcripts/${l.tid}/update`, { finish: true });
    if (r.ok) setCur((c) => (c ? { ...c, status: 'done', pending: Math.max(c.pending, 1) } : c));
    void refreshList();
  };

  const open = async (id: string) => {
    if (rec) return;
    const r = await fetch(url(`/api/transcripts/${id}`)).then((x) => x.json());
    setCur(r); setText(r.text); setDirty(false); setProp(null);
  };
  const save = async () => {
    if (!cur || !dirty) return;
    await api(`/api/transcripts/${cur.id}/update`, { text }); setDirty(false); void refreshList();
  };
  const del = async (id: string) => {
    if (!confirm('Delete this transcript?')) return;
    await api(`/api/transcripts/${id}/delete`, {});
    if (cur?.id === id) { setCur(null); setText(''); setProp(null); }
    void refreshList();
  };

  const route = async () => {
    if (!cur || !text.trim()) return;
    await save();
    setProp('loading');
    const r = await api<Proposal & { error?: string }>(`/api/transcripts/${cur.id}/route`, { text });
    if (!r.ok) { setProp(null); return setErr(r.data.error ?? 'Routing failed'); }
    setProp(r.data);
  };

  useEffect(() => { if (rec && area.current) area.current.scrollTop = area.current.scrollHeight; }, [rec, text, partial]);

  const cwds = [...new Set(agents.map((a) => a.cwd).filter(Boolean))];
  const p = typeof prop === 'object' && prop ? prop : null;
  const patch = (v: Partial<Proposal>) => setProp((x) => (x && x !== 'loading' ? { ...x, ...v } : x));

  const confirmSend = async () => {
    if (!p) return;
    patch({ busy: true, sendErr: '' } as any);
    let id = p.target;
    if (id === 'new') {
      const r = await api<{ id: string; error?: string }>('/api/agents', { name: p.newName.trim() || 'transcript task', cwd: p.newCwd });
      if (!r.ok) return patch({ busy: false, sendErr: r.data.error ?? 'Could not create the agent' } as any);
      id = r.data.id;
    }
    const s = await api<{ error?: string }>(`/api/agents/${id}/send`, { text: p.message });
    if (!s.ok) return patch({ busy: false, sendErr: s.data.error ?? 'Send failed' } as any);
    setProp(null); onOpenAgent(id);
  };

  const state = model.state === 'loading' ? 'loading the speech model (first run downloads it)…' : model.state === 'error' ? `speech model error: ${model.error}` : '';

  return (
    <section className="chat rec">
      <div className="chat-head">
        <div className="chat-title"><span className="chat-name">record transcript</span><span className="dim">microphone → local Whisper → agent</span></div>
        <button className="ghost" onClick={onClose}>close</button>
      </div>
      <div className="rec-body">
        <aside className="rec-list">
          <button className={rec ? 'danger' : 'on'} onClick={rec ? stop : start}>{rec ? '■ stop recording' : '● start recording'}</button>
          {list.map((t) => (
            <div key={t.id} className={`rec-item${cur?.id === t.id ? ' sel' : ''}`} onClick={() => open(t.id)}>
              <b>{t.title}</b>
              <span className="meta">{ago(t.createdAt)}{t.pending ? ' · transcribing…' : ''}</span>
              <span className="meta">{t.text || '(no speech yet)'}</span>
              <button className="ghost sm danger" onClick={(e) => { e.stopPropagation(); void del(t.id); }}>delete</button>
            </div>
          ))}
          {!list.length && <div className="meta">no transcripts yet</div>}
        </aside>
        <div className="rec-main">
          {err && <div className="dupe">{err}</div>}
          {state && <div className="meta">{state}</div>}
          {!cur ? <div className="meta">Press “start recording”, talk, then stop. The transcript appears here (live, a few seconds behind your voice). You can edit it before it is sent.</div> : <>
            <div className="meta">{rec ? <span className="rec-dot">● recording</span> : cur.pending ? 'transcribing the last audio…' : 'saved'} · {cur.title}</div>
            <textarea ref={area} className="rec-text" value={rec && partial ? `${text}${text ? '\n' : ''}${partial} …` : text} readOnly={rec} placeholder={rec ? 'listening…' : ''}
              onChange={(e) => { setText(e.target.value); setDirty(true); }} onBlur={save} />
            <div className="rec-actions">
              <button className="on" disabled={rec || !text.trim() || !!cur.pending || prop === 'loading'} onClick={route}>
                {prop === 'loading' ? 'finding the right agent…' : 'send to agent…'}
              </button>
            </div>
          </>}
          {p && (
            <div className="rec-confirm">
              <b>Send this to an agent?</b>
              {p.reason && <div className="meta">suggested because: {p.reason}</div>}
              <label>agent
                <select value={p.target} onChange={(e) => patch({ target: e.target.value })}>
                  {agents.filter((a) => a.control !== 'readonly').map((a) => <option key={a.id} value={a.id}>{a.name} — {a.status} ({a.id.slice(0, 8)})</option>)}
                  <option value="new">+ new agent</option>
                </select>
              </label>
              {p.target === 'new' && <>
                <label>name <input value={p.newName} onChange={(e) => patch({ newName: e.target.value })} /></label>
                <label>directory
                  <select value={p.newCwd} onChange={(e) => patch({ newCwd: e.target.value })}>
                    {!cwds.includes(p.newCwd) && <option value={p.newCwd}>{p.newCwd || '(choose)'}</option>}
                    {cwds.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </label>
              </>}
              <label>message to send (editable)
                <textarea className="rec-text" value={p.message} onChange={(e) => patch({ message: e.target.value })} />
              </label>
              {(p as any).sendErr && <div className="dupe">{(p as any).sendErr}</div>}
              <div className="rec-actions">
                <button className="ghost" onClick={() => setProp(null)}>cancel</button>
                <button className="on" disabled={(p as any).busy || !p.message.trim() || (p.target === 'new' && !p.newCwd)} onClick={confirmSend}>yes, send</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
