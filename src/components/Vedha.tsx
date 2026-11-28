import { useCallback, useEffect, useRef, useState } from 'react';
import { api, url } from '../api';
import type { Agent } from '../types';

type Phase = 'off' | 'idle' | 'convo' | 'thinking' | 'confirm' | 'sending';
interface Turn { role: 'user' | 'vedha'; text: string }
interface Plan { target: string; newName: string; newCwd: string; reason: string; message: string; heard: string }

const RATE = 16000, FRAME = 2048;           // 128 ms per audio frame
const END_SILENCE = 8, MAX_FRAMES = 160;    // ~1 s of silence ends a phrase; 20 s hard cap
const PREROLL = 3, MIN_SPEECH = 5;           // a phrase needs ~0.6 s of actual speech
const STALE_MS = 10000;                       // a queued phrase older than this is dropped unheard
const REPLY_PAUSE_MS = 900;   // quiet time after the last transcribed phrase before Vedha answers
const CONVO_IDLE_MS = 90000;  // no one talking for this long: back to waiting for the wake word

/** Similarity of two words, 0..1 (Whisper often hears "Vedha" as "Veda", "Beda", ...). */
function sim(a: string, b: string) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return 1 - d[a.length][b.length] / Math.max(a.length, b.length, 1);
}

/** If a wake word ("Vedha", maybe preceded by "hey") opens the phrase, return what follows it. */
export function findWake(text: string): string | null {
  const tokens = text.trim().split(/\s+/);
  for (let i = 0; i < Math.min(4, tokens.length); i++) {
    const w = tokens[i].toLowerCase().replace(/[^a-z]/g, '');
    if (w.length >= 3 && sim(w, 'vedha') >= 0.6) return tokens.slice(i + 1).join(' ').replace(/^[\s,.:;!?-]+/, '');
  }
  return null;
}

/** A warm female Indian-English voice: Neerja (online, natural) first, then Heera (installed), then any natural English voice. */
function pickVoice(): SpeechSynthesisVoice | undefined {
  const all = window.speechSynthesis.getVoices();
  const en = all.filter((x) => x.lang.toLowerCase().startsWith('en'));
  const inn = all.filter((x) => x.lang.toLowerCase().replace('_', '-') === 'en-in');
  return inn.find((x) => /neerja/i.test(x.name)) ?? inn.find((x) => /heera/i.test(x.name))
    ?? inn.find((x) => !/prabhat|ravi/i.test(x.name)) ?? en.find((x) => /natural/i.test(x.name) && /jenny|aria|ava|libby|sonia|emma/i.test(x.name)) ?? en[0];
}

function wav(frames: Float32Array[]): Blob {
  const n = frames.reduce((s, f) => s + f.length, 0);
  const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 1, true); v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  let o = 44;
  for (const f of frames) for (let i = 0; i < f.length; i++, o += 2) v.setInt16(o, Math.max(-1, Math.min(1, f[i])) * 0x7fff, true);
  return new Blob([buf], { type: 'audio/wav' });
}

export interface Wake { kind: 'one' | 'many'; id?: string; name?: string; rest?: string; say: string }
interface Props { agents: Agent[]; enabled: boolean; paused: boolean; onOff: () => void; onOpenAgent: (id: string) => void }

export function Vedha({ agents, enabled, paused, onOff, onOpenAgent }: Props) {
  const [phase, setPhaseState] = useState<Phase>('off');
  const [heard, setHeard] = useState('');
  const [said, setSaid] = useState('');
  const [speaking, setSpeaking] = useState(false);
  const [note, setNote] = useState('');
  const [level, setLevel] = useState(0);
  const [target, setTarget] = useState<{ id: string; name: string } | null>(null); // "hey <agent>": talking to that agent directly
  const targetRef = useRef<{ id: string; name: string } | null>(null);
  const [msgPending, setMsgPending] = useState<{ agent: string; message: string } | null>(null);
  const [plan, setPlan] = useState<(Plan & { err?: string }) | null>(null);
  const phaseRef = useRef<Phase>('off');
  const planRef = useRef<Plan | null>(null);
  const pausedRef = useRef(paused);
  const speakingRef = useRef(false);
  const talkingRef = useRef(false);
  const inflight = useRef(0);
  const buffer = useRef<string[]>([]);
  const hist = useRef<Turn[]>([]);
  const flushTimer = useRef<number | undefined>(undefined);
  const idleTimer = useRef<number | undefined>(undefined);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const ctxRef = useRef<AudioContext | null>(null);
  pausedRef.current = paused;
  const onOpenAgentRef = useRef(onOpenAgent); onOpenAgentRef.current = onOpenAgent;

  const setPhase = (p: Phase) => { phaseRef.current = p; setPhaseState(p); };
  const flash = (t: string, ms = 6000) => { setNote(t); window.setTimeout(() => setNote((n) => (n === t ? '' : n)), ms); };

  const beep = (f: number) => {
    const c = ctxRef.current; if (!c) return;
    const o = c.createOscillator(), g = c.createGain();
    o.frequency.value = f; g.gain.value = 0.08; o.connect(g); g.connect(c.destination);
    o.start(); o.stop(c.currentTime + 0.12);
  };

  /** Say it out loud; the microphone is ignored while Vedha talks (no hearing itself). */
  const speak = useCallback((text: string) => new Promise<void>((resolve) => {
    setSaid(text);
    const synth = window.speechSynthesis;
    if (!synth || !text) return resolve();
    synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const v = pickVoice(); if (v) u.voice = v;
    u.rate = 0.93; u.pitch = 1.08; u.volume = 0.95; // slower, softer, a little warmer
    let finished = false;
    const done = () => {
      if (finished) return; finished = true; clearTimeout(watchdog);
      window.setTimeout(() => { speakingRef.current = false; setSpeaking(false); resolve(); }, 350);
    };
    // if the engine never reports the end (no voice installed, ...), never stay muted
    const watchdog = window.setTimeout(done, 3000 + text.length * 120);
    u.onend = done; u.onerror = done;
    speakingRef.current = true; setSpeaking(true);
    synth.speak(u);
  }), []);

  const touch = useCallback(() => {
    clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => {
      if (phaseRef.current === 'convo') { beep(440); goIdle(); }
    }, CONVO_IDLE_MS);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const goIdle = useCallback(() => {
    clearTimeout(idleTimer.current); clearTimeout(flushTimer.current);
    buffer.current = []; hist.current = []; planRef.current = null; setMsgPending(null);
    setPlan(null); setHeard(''); setSaid(''); targetRef.current = null; setTarget(null); setPhase('idle');
  }, []);

  const nameOf = (id: string, fallback: string) => agents.find((a) => a.id === id)?.name ?? (fallback || 'a new agent');

  /** One conversational turn: what you said -> Vedha's spoken answer (and maybe a brief for an agent). */
  const turn = useCallback(async (userText: string | null, force = false) => {
    if (userText) hist.current.push({ role: 'user', text: userText });
    if (!userText && !force) return;
    setPhase('thinking');
    const r = await api<{ say: string; end: boolean; open?: string; confirm?: { agent: string; message: string }; plan?: Plan; error?: string }>('/api/vedha/say', { text: userText ?? '', force, agent: force ? '' : targetRef.current?.id ?? '' });
    if (!r.ok) {
      setPhase('convo'); touch();
      await speak(r.data.error?.includes('did not') ? 'Sorry, I am not responding. Please try again.' : 'Sorry, I could not process that.');
      return;
    }
    const { say, end, plan: pl, open, confirm } = r.data;
    setMsgPending(confirm ?? null); // "Shall I send it?" for a spoken message to one agent
    if (open) onOpenAgentRef.current(open); // "take me to <agent>"
    if (pl) {
      const p = { ...pl, heard: hist.current.filter((h) => h.role === 'user').map((h) => h.text).join(' ') };
      planRef.current = p; setPlan(p); setPhase('confirm');
      const line = `${say || 'Understood.'} Shall I send it to ${nameOf(p.target, p.newName)}?`;
      hist.current.push({ role: 'vedha', text: line });
      await speak(line);
      return;
    }
    if (say) hist.current.push({ role: 'vedha', text: say });
    setPhase(end ? 'convo' : 'convo'); touch();
    await speak(say);
    if (end) goIdle();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, goIdle, speak, touch]);

  const send = useCallback(async () => {
    const p = planRef.current; if (!p) return;
    setPhase('sending');
    let id = p.target;
    if (id === 'new') {
      const r = await api<{ id: string; error?: string }>('/api/agents', { name: p.newName.trim() || 'voice task', cwd: p.newCwd });
      if (!r.ok) { setPlan({ ...p, err: r.data.error ?? 'Could not create the agent' }); return setPhase('confirm'); }
      id = r.data.id;
    }
    const s = await api<{ error?: string }>(`/api/agents/${id}/send`, { text: p.message });
    if (!s.ok) { setPlan({ ...p, err: s.data.error ?? 'Send failed' }); return setPhase('confirm'); }
    const line = `Done. Sent to ${nameOf(id, p.newName)}.`;
    flash(line); hist.current.push({ role: 'vedha', text: line });
    planRef.current = null; setPlan(null); setPhase('convo'); touch();
    await speak(line);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, speak, touch]);
  const sendRef = useRef(send); sendRef.current = send;
  useEffect(() => { if (plan) planRef.current = plan; }, [plan]);

  const cancelPlan = useCallback(async () => {
    planRef.current = null; setPlan(null); setPhase('convo'); touch();
    hist.current.push({ role: 'vedha', text: 'Cancelled.' });
    await speak('Okay, cancelled.');
  }, [speak, touch]);
  const cancelRef = useRef(cancelPlan); cancelRef.current = cancelPlan;

  /** Answer once the speaker has paused: nothing being said, nothing still being transcribed. */
  const scheduleFlush = useCallback(() => {
    clearTimeout(flushTimer.current);
    flushTimer.current = window.setTimeout(function check() {
      if (phaseRef.current !== 'convo') return;
      if (talkingRef.current || inflight.current > 0 || speakingRef.current) { flushTimer.current = window.setTimeout(check, 400); return; }
      const text = buffer.current.join(' ').trim(); buffer.current = [];
      if (text) void turn(text);
    }, REPLY_PAUSE_MS);
  }, [turn]);

  // what was heard -> next step
  const onText = useCallback(async (text: string, wake?: Wake | null) => {
    const t = text.trim(); if (!t) return;
    const ph = phaseRef.current;
    /** "hey <agent>": that agent takes over (also while Vedha, or another agent, is already being talked to). */
    const callAgent = (w: Wake) => {
      if (w.kind === 'one' && w.id) {
        const tg = { id: w.id, name: w.name ?? '' };
        clearTimeout(flushTimer.current);
        beep(880); hist.current = []; buffer.current = []; setMsgPending(null); targetRef.current = tg; setTarget(tg); setPhase('convo'); touch();
        onOpenAgentRef.current(tg.id); // show that agent's screen
        const after = (w.rest ?? '').trim();
        if (after) { setHeard(after); buffer.current.push(after); scheduleFlush(); } else setHeard('');
        void speak(w.say);
      } else void speak(w.say); // several matches: say so, keep the current state
    };
    if (ph === 'idle') {
      const rest = findWake(t);
      if (rest === null) { if (wake) callAgent(wake); return; }
      beep(880); hist.current = []; buffer.current = []; setPhase('convo'); touch();
      if (rest.split(/\s+/).filter(Boolean).length >= 1) { setHeard(rest); buffer.current.push(rest); scheduleFlush(); }
      else { setHeard(''); void speak('Yes?'); }
    } else if (ph === 'convo') {
      const rest = findWake(t);
      if (rest === null && wake) { callAgent(wake); return; }
      const clean = rest !== null ? rest : t;
      if (!clean) return;
      touch(); setHeard(clean); buffer.current.push(clean); scheduleFlush();
    } else if (ph === 'confirm') {
      const w = t.toLowerCase().replace(/[^a-z' ]/g, ' ').replace(/\s+/g, ' ').trim();
      if (w.split(' ').length > 12) return; // a long phrase is not an answer
      if (/\b(no|nope|cancel|discard|don'?t|do not|stop|never ?mind|wait|hold on)\b/.test(w)) void cancelRef.current();
      else if (/\b(yes|yeah|yep|yup|send|sent|sand|go ahead|confirm|approve|okay|ok|sure|do it|proceed)\b/.test(w)) void sendRef.current();
    }
  }, [scheduleFlush, speak, touch]);
  const onTextRef = useRef(onText); onTextRef.current = onText;

  // microphone + phrase detection
  useEffect(() => {
    if (!enabled) { setPhase('off'); return; }
    let stop = false, stream: MediaStream | null = null, ctx: AudioContext | null = null, proc: ScriptProcessorNode | null = null;
    (async () => {
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
      catch (e) { flash(`Microphone not available: ${(e as Error).message}`, 12000); onOff(); return; }
      if (stop) { stream.getTracks().forEach((t) => t.stop()); return; }
      ctx = new AudioContext({ sampleRate: RATE }); ctxRef.current = ctx;
      const src = ctx.createMediaStreamSource(stream);
      proc = ctx.createScriptProcessor(FRAME, 1, 1);
      src.connect(proc); proc.connect(ctx.destination);
      setPhase('idle');
      const talkingFlag = (v: boolean) => { talkingRef.current = v; };
      let talking = false, quiet = 0, speech = 0, buf: Float32Array[] = [];
      const recent: number[] = []; // loudness of the last ~8 s: the room's noise level, whatever it is
      const pre: Float32Array[] = [];
      proc.onaudioprocess = (e) => {
        if (pausedRef.current || speakingRef.current || phaseRef.current === 'thinking' || phaseRef.current === 'sending') { talking = false; talkingFlag(false); buf = []; pre.length = 0; return; }
        const f = new Float32Array(e.inputBuffer.getChannelData(0));
        let s = 0; for (let i = 0; i < f.length; i++) s += f[i] * f[i];
        const rms = Math.sqrt(s / f.length);
        setLevel(Math.min(1, rms * 12));
        recent.push(rms); if (recent.length > 64) recent.shift();
        const floor = [...recent].sort((x, y) => x - y)[Math.floor(recent.length * 0.25)]; // quiet-end of recent sound
        const loud = rms > Math.max(0.015, floor * 2.5); // speech must clearly stand out of steady noise (a fan, a crowd, music)
        if (!talking) {
          pre.push(f); if (pre.length > PREROLL) pre.shift();
          if (loud) { talking = true; talkingFlag(true); quiet = 0; speech = 1; buf = [...pre]; }
          return;
        }
        buf.push(f);
        if (loud) { speech++; quiet = 0; } else quiet++;
        if (quiet >= END_SILENCE || buf.length >= MAX_FRAMES) {
          const frames = buf, ok = speech >= MIN_SPEECH;
          talking = false; talkingFlag(false); buf = []; pre.length = 0; speech = 0;
          if (ok) {
            const blob = wav(frames);
            inflight.current++;
            const queuedAt = Date.now();
            chain.current = chain.current.then(async () => {
              try {
                if (Date.now() - queuedAt > STALE_MS) return; // backlog of old room noise: skip it, never let it delay what you say now
                const r = await fetch(url('/api/vedha/listen'), { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: blob });
                const d = await r.json();
                if (r.ok && d.text) { setHeard(d.text); await onTextRef.current(d.text, d.wake); }
              } catch { /* backend restarting: ignore this phrase */ }
              finally { inflight.current--; }
            });
          }
        }
      };
    })();
    return () => {
      stop = true; clearTimeout(idleTimer.current); clearTimeout(flushTimer.current); window.speechSynthesis?.cancel(); speakingRef.current = false;
      if (proc) proc.onaudioprocess = null;
      stream?.getTracks().forEach((t) => t.stop());
      void ctx?.close(); ctxRef.current = null;
    };
  }, [enabled, onOff]);

  if (!enabled && !note) return null;
  const patch = (v: Partial<Plan>) => setPlan((x) => (x ? { ...x, ...v } : x));
  const cwds = [...new Set(agents.map((a) => a.cwd).filter(Boolean))];
  const label = paused ? 'paused (recorder open)' : phase === 'idle' ? 'say “Vedha …” or “hey <agent>”' : speaking ? 'speaking…' : phase === 'convo' ? (target ? `talking to ${target.name}…` : 'listening…')
    : phase === 'thinking' ? 'thinking…' : phase === 'sending' ? 'sending…' : phase === 'confirm' ? 'confirm below (or say “send” / “cancel”)' : '';
  const inConvo = phase === 'convo' || phase === 'thinking' || phase === 'confirm' || phase === 'sending';

  return (
    <>
      <div className={`vedha ${phase}${paused ? ' paused' : ''}${speaking ? ' speaking' : ''}`}>
        <span className="vedha-orb" style={{ transform: `scale(${1 + level * 0.8})` }} />
        <div className="vedha-body">
          <b>Vedha</b> <span className="meta">{enabled ? label : ''}</span>
          {enabled && inConvo && heard && <div className="meta vedha-heard">you: {heard}</div>}
          {enabled && inConvo && said && <div className="vedha-said">{said}</div>}
          {note && <div className="meta">{note}</div>}
          {enabled && inConvo && (
            <div className="vedha-btns">
              {speaking && <button className="ghost sm" onClick={() => window.speechSynthesis.cancel()}>skip</button>}
              {phase === 'convo' && msgPending && <>
                <button className="on sm" title={`Send to ${msgPending.agent}`} onClick={() => void turn('yes')}>send it</button>
                <button className="ghost sm" onClick={() => void turn('cancel')}>cancel</button>
              </>}
              {phase === 'convo' && !target && hist.current.length > 0 && <button className="ghost sm" title="Consolidate this conversation into a brief for an agent" onClick={() => void turn(null, true)}>send summary to agent</button>}
              <button className="ghost sm" onClick={() => { window.speechSynthesis?.cancel(); speakingRef.current = false; setSpeaking(false); goIdle(); }}>end</button>
            </div>
          )}
        </div>
      </div>
      {plan && phase !== 'idle' && (
        <div className="vedha-modal" role="dialog">
          <div className="rec-confirm">
            <b>Send this brief to an agent?</b>
            <div className="meta">consolidated from your conversation with Vedha · say “send it” or “cancel”</div>
            {heard && <div className="meta vedha-heard">I heard: “{heard}”</div>}
            {plan.reason && <div className="meta">{plan.reason}</div>}
            <label>agent
              <select value={plan.target} onChange={(e) => patch({ target: e.target.value })}>
                {agents.filter((a) => a.control !== 'readonly').map((a) => <option key={a.id} value={a.id}>{a.name} — {a.status} ({a.id.slice(0, 8)})</option>)}
                <option value="new">+ new agent</option>
              </select>
            </label>
            {plan.target === 'new' && <>
              <label>name <input value={plan.newName} onChange={(e) => patch({ newName: e.target.value })} /></label>
              <label>directory
                <select value={plan.newCwd} onChange={(e) => patch({ newCwd: e.target.value })}>
                  {!cwds.includes(plan.newCwd) && <option value={plan.newCwd}>{plan.newCwd || '(choose)'}</option>}
                  {cwds.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>
            </>}
            <label>brief (editable)
              <textarea className="rec-text" value={plan.message} onChange={(e) => { patch({ message: e.target.value }); planRef.current = { ...plan, message: e.target.value }; }} />
            </label>
            {plan.err && <div className="dupe">{plan.err}</div>}
            <div className="rec-actions">
              <button className="ghost" onClick={() => void cancelPlan()}>cancel</button>
              <button className="on" disabled={phase === 'sending' || !plan.message.trim() || (plan.target === 'new' && !plan.newCwd)}
                onClick={() => { planRef.current = plan; void send(); }}>yes, send</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
