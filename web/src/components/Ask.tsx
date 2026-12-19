// Ask panel on a canvas tile, labeled BTW in the interface: questions about the task, answered by a separate read-only agent (server/ask.ts).
// The task's own agent gets no input. The panel polls the thread while an answer is on its way.
import { taskRef } from '../address';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import type { AskItem, AskThread, SpinOffExchange, Task } from '../api';
import { api } from '../api';

const md = (s: string) => DOMPurify.sanitize(marked.parse(s, { async: false }) as string);
const secs = (ms?: number) => ms === undefined ? '' : `${(ms / 1000).toFixed(1)} s`;

// The questions and answers of one thread. The task panel and the document viewers (DocumentTools.tsx) show it.
export function AskItems({ thread, stop, extra }: { thread: AskThread; stop: () => void; extra?: (item: AskItem) => ReactNode }) {
  return <>{thread.items.map((i, n) => (
    <div key={n} className="ask-item">
      <div className="ask-q">{i.q}</div>
      {i.steps.length > 0 && <div className="ask-steps">{i.steps.map((s, k) => <div key={k}>{s}</div>)}</div>}
      {i.state === 'running' ? <div className="ask-wait">Working… <button className="btn" onClick={stop}>Stop</button></div>
        : <div className={`ask-a md ${i.state}`} dangerouslySetInnerHTML={{ __html: md(i.a || '') }} />}
      {i.state !== 'running' && <div className="ask-meta">{[i.costUsd !== undefined ? `$${i.costUsd.toFixed(3)}` : '', secs(i.ms), i.agent === 'codex' ? 'Codex' : 'Claude Code', i.model, i.account].filter(Boolean).join(' · ')}</div>}
      {extra?.(i)}
    </div>
  ))}</>;
}

export function AskPanel({ task, close, onSpinOff }: { task: Task; close: () => void; onSpinOff: (exchange: SpinOffExchange, task: Task) => void }) {
  const [thread, setThread] = useState<AskThread>({ items: [] });
  const [q, setQ] = useState('');
  const [err, setErr] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const busy = thread.items.some(i => i.state === 'running');

  useEffect(() => { api.askThread(task.id).then(setThread).catch(e => setErr(String(e.message || e))); }, [task.id]);
  useEffect(() => {
    if (!busy) return;
    const iv = setInterval(() => api.askThread(task.id).then(setThread).catch(() => {}), 800);
    return () => clearInterval(iv);
  }, [busy, task.id]);
  const count = thread.items.length, last = thread.items[count - 1];
  useEffect(() => { list.current?.scrollTo({ top: list.current.scrollHeight }); }, [count, last?.state, last?.steps.length]);

  const send = async () => {
    const text = q.trim(); if (!text || busy) return;
    setErr(''); setQ('');
    try { setThread(await api.ask(task.id, text)); } catch (e) { setErr(String((e as Error).message || e)); setQ(text); }
  };

  return (
    <div className="ask" onMouseDown={e => e.stopPropagation()}>
      <div className="ask-h">
        <b>BTW about {taskRef(task)}</b>
        <span className="sub" title="BTW: ask a separate agent a side question about this session. The running agent does not see it.">Ask a separate agent a side question about this session. {taskRef(task)} does not see it.</span>
        <span className="sp" />
        {count > 0 && !busy && <button className="btn" title="Start a new thread (the next question starts a new conversation)" onClick={() => api.askClear(task.id).then(setThread)}>New thread</button>}
        <button className="btn ghost icon" title="Close (the thread is kept)" aria-label="Close BTW panel" onClick={close}>✕</button>
      </div>
      <div className="ask-list" ref={list}>
        {!count && <div className="ask-empty">For example: “What has it done so far?”, “Why is it waiting?”, “Which files did it change?”</div>}
        <AskItems thread={thread} stop={() => api.askStop(task.id)} extra={i => i.state === 'done' && i.a ? <button className="btn" onClick={() => onSpinOff({ sourceNum: task.num, question: i.q, answer: i.a! }, task)}>Start task</button> : null} />
      </div>
      {err && <div className="ask-err">{err}</div>}
      <div className="ask-in field">
        <textarea value={q} autoFocus rows={2} aria-label="BTW side question about this session" placeholder={busy ? 'Wait for the answer…' : count ? 'Ask a follow-up side question (Enter sends, Shift+Enter adds a line)' : 'Ask a side question about this session (Enter sends)'}
          onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } if (e.key === 'Escape') close(); }} />
        <button className="btn primary" disabled={busy || !q.trim()} onClick={send}>Send</button>
      </div>
    </div>
  );
}
