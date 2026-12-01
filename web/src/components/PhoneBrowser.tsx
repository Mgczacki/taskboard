// The browser of a task on the full screen of a phone (Phone.tsx). It shows the same screencast as TaskBrowser.tsx
// (browserView.tsx) and sends touch and keyboard input to the page (browserTouch.ts).
// - It never changes the size of the page (keepSize): the agent and the Mac view keep theirs. Two fingers zoom the
//   picture on the phone.
// - The page's questions (alert, confirm, prompt), select lists, date fields and context menu are bars and sheets here.
// - File upload is not part of this view: the user gets a line that names the Mac.
// - The view closes the socket when it closes, and reports 'visible' off in the background, so the screencast stops.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { KEEP, inputMessages, keyDownMessages, pinched, placed, touchInput, type Zoom } from '../browserTouch';
import { AgentPointer, AgentStrip, I, Icon, TabList, tabName, useBrowserView } from './browserView';

// The part of the screen above the phone keyboard. iOS does not make the page smaller for the keyboard.
function useVisibleArea(): CSSProperties {
  const read = () => { const v = window.visualViewport; return v ? { top: Math.round(v.offsetTop), height: Math.round(v.height) } : { top: 0, height: window.innerHeight }; };
  const [area, setArea] = useState(read);
  useEffect(() => {
    const v = window.visualViewport; if (!v) return;
    const f = () => setArea(prev => { const n = read(); return n.top === prev.top && n.height === prev.height ? prev : n; });
    v.addEventListener('resize', f); v.addEventListener('scroll', f);
    return () => { v.removeEventListener('resize', f); v.removeEventListener('scroll', f); };
  }, []);
  return area;
}

export function PhoneBrowser({ id, title, onClose }: { id: string; title: string; onClose: () => void }) {
  const area = useVisibleArea();
  const v = useBrowserView(id, { keepSize: true });
  const { tabs, active, activeTab, nav, frame, send, screen, canvas, widget, menu, dialog } = v;
  const [addr, setAddr] = useState(''), [editing, setEditing] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [typing, setTyping] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [zoom, setZoom] = useState<Zoom>({ z: 1, x: 0, y: 0 });
  const picture = useRef<HTMLDivElement>(null), kb = useRef<HTMLTextAreaElement>(null), composing = useRef(false);
  const url = activeTab?.url === 'about:blank' ? '' : activeTab?.url || '';
  useEffect(() => { if (!editing) setAddr(url); }, [url, editing]);
  useEffect(() => setZoom({ z: 1, x: 0, y: 0 }), [active, frame.w, frame.h]);
  useEffect(() => {
    const el = screen.current; if (!el) return;
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    const ro = new ResizeObserver(read); ro.observe(el);
    return () => ro.disconnect();
  }, [v.running]);

  // the newest values for the gestures, which live as long as the view
  const now = useRef({ size, frame }); now.current = { size, frame };
  const [touch] = useState(() => touchInput({
    box: () => picture.current?.getBoundingClientRect() || null,
    frame: () => v.frameSize.current,
    send,
    pinch: p => { const r = screen.current?.getBoundingClientRect(); if (r) setZoom(z => pinched(z, { ...p, cx: p.cx - r.left, cy: p.cy - r.top }, now.current.size, now.current.frame)); },
    onInput: kind => { v.userAt.current = Date.now(); if (kind !== 'swipe') v.peek(); if (kind === 'long') navigator.vibrate?.(15); },
  }));
  useEffect(() => () => touch.stop(), []);
  const pt = (e: React.PointerEvent) => ({ id: e.pointerId, x: e.clientX, y: e.clientY });
  const sendAll = (list: object[]) => { if (list.length) v.userAt.current = Date.now(); list.forEach(send); };
  const resetField = () => { const el = kb.current; if (el) { el.value = KEEP; el.setSelectionRange(1, 1); } };
  // the keyboard opens only for a focus in the tap itself
  const toggleKeyboard = () => { if (typing) kb.current?.blur(); else { resetField(); kb.current?.focus({ preventScroll: true }); } };
  const go = () => { const a = addr.trim(); (document.activeElement as HTMLElement | null)?.blur(); if (a) send({ type: 'nav', action: 'go', url: a }); };
  const at = placed(zoom, size, frame);
  const waiting = tabs.some(t => t.dialog), offered = v.offers.filter(o => o !== active && tabs.some(t => t.id === o));
  const closeSheets = () => { setSheet(false); v.setWidget(null); v.setMenu(null); };

  return <div className="ph-browser bw" style={area} role="dialog" aria-label={`Browser of ${title}`}>
    <header className="ph-b-head">
      <button className="btn ghost" onClick={onClose} aria-label="Close the browser view">‹ Task</button>
      <b>{title}</b>
      {v.running && <button className={`btn ghost ${v.followAgent ? 'on' : ''}`} onClick={() => v.toggleFollow()} aria-pressed={v.followAgent}>Follow agent: {v.followAgent ? 'On' : 'Off'}</button>}
    </header>
    {v.running === false ? <Stopped v={v} /> : <>
      <form className="ph-b-addr" onSubmit={e => { e.preventDefault(); go(); }}>
        <input value={editing ? addr : addr.replace(/^https?:\/\//, '')} onChange={e => setAddr(e.target.value)} onFocus={e => { setEditing(true); const el = e.target; setTimeout(() => el.select(), 0); }} onBlur={() => setEditing(false)}
          placeholder="Type an address" aria-label="Address" inputMode="url" enterKeyHint="go" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} />
        {nav.loading && <div className="bw-progress" />}
      </form>
      <AgentStrip who="The agent is using this browser" evt={v.agentEvt} ask={v.ask} note={v.askNote} setNote={v.setAskNote} userAt={v.userAt} onDone={v.askDone} />
      {v.chooser && <div className="bw-agentline both" role="status"><span className="bw-what">The page asks for a file. Choose the file in Taskboard on the Mac.</span><button className="btn" onClick={() => v.setChooser(null)}>OK</button></div>}
      {dialog && <div className="bw-dialog" role="alertdialog" aria-label="The page waits for an answer">
        <span className="bw-dialog-t"><b>{dialog.type === 'beforeunload' ? 'Leave this page?' : dialog.type === 'alert' ? 'The page says:' : 'The page asks:'}</b> {dialog.message}</span>
        {dialog.type === 'prompt' && <input className="bw-dialog-in" value={v.promptText} onChange={e => v.setPromptText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') v.answer(true); }} aria-label="Answer" />}
        {dialog.type !== 'alert' && <button className="btn" onClick={() => v.answer(false)}>{dialog.type === 'beforeunload' ? 'Stay' : 'Cancel'}</button>}
        <button className="btn primary" onClick={() => v.answer(true)}>{dialog.type === 'beforeunload' ? 'Leave' : 'OK'}</button>
      </div>}
      {v.err && <div className="banner">{v.err} <button className="btn ghost" onClick={() => v.setErr('')}>OK</button></div>}
      <div className={`ph-b-screen ${v.framed ? 'framed' : ''}`} ref={screen}
        onPointerDown={e => { e.preventDefault(); try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* the touch ended */ } touch.down(pt(e)); }}
        onPointerMove={e => touch.move(pt(e))} onPointerUp={e => touch.up(e.pointerId)} onPointerCancel={e => touch.cancel(e.pointerId)}
        onMouseDown={e => e.preventDefault()} onContextMenu={e => e.preventDefault()}>
        <div className="ph-b-picture" ref={picture} style={{ left: at.x, top: at.y, width: at.w, height: at.h }}>
          <canvas ref={canvas} />
          {v.agentEvt && <AgentPointer evt={v.agentEvt} frame={frame} active={active} />}
        </div>
        {v.inWindow && <div className="ph-b-note">This browser is in its own window on the Mac.</div>}
        {!v.framed && <div className="bw-wait"><span className="bw-spin" />{v.running === null ? 'Connecting…' : 'Waiting for the page…'}</div>}
      </div>
      {v.flash && <div className="ph-b-flash" role="status">{v.flash}</div>}
      {zoom.z > 1.01 && <button className="ph-b-zoom" onClick={() => setZoom({ z: 1, x: 0, y: 0 })} aria-label="Show the whole page">{Math.round(zoom.z * 100)}%</button>}
      <textarea ref={kb} className="ph-b-kb" aria-label="Keyboard input for the page" defaultValue={KEEP} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} tabIndex={-1}
        onFocus={() => setTyping(true)} onBlur={() => setTyping(false)}
        onKeyDown={e => {
          const list = keyDownMessages({ key: e.key, isComposing: composing.current || e.nativeEvent.isComposing, keyCode: e.keyCode }, (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0));
          if (list.length) { e.preventDefault(); sendAll(list); }
        }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionUpdate={e => sendAll([{ type: 'ime', text: e.data || '' }])}
        onCompositionEnd={e => { composing.current = false; sendAll([{ type: 'text', text: e.data || '' }]); resetField(); }}
        onPaste={e => { e.preventDefault(); const text = e.clipboardData.getData('text/plain'); if (text) sendAll([{ type: 'paste', text: text.slice(0, 300000), html: '', image: '' }]); }}
        onInput={e => { const ne = e.nativeEvent as InputEvent; if (composing.current || ne.isComposing || ne.inputType === 'insertCompositionText') return; sendAll(inputMessages(ne.inputType || '', ne.data)); resetField(); }} />
      <nav className="ph-b-bar">
        <button onClick={v.back} disabled={!nav.canBack} aria-label="Back"><Icon d={I.back} size={22} /></button>
        <button onClick={v.forward} disabled={!nav.canForward} aria-label="Forward"><Icon d={I.forward} size={22} /></button>
        <button onClick={v.reload} aria-label={nav.loading ? 'Stop loading' : 'Reload'}><Icon d={nav.loading ? I.stop : I.reload} size={22} /></button>
        <button className={typing ? 'on' : ''} onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={toggleKeyboard} aria-pressed={typing} aria-label={typing ? 'Hide the keyboard' : 'Keyboard'}><Icon d="M3 6h18v12H3zM7 10h.5M12 10h.5M17 10h.5M8 14h8" size={22} /></button>
        <button onClick={() => setSheet(true)} aria-label={`All ${tabs.length} tabs`}><span className="ph-b-count">{tabs.length}</span>{(waiting || offered.length > 0) && <i className={waiting ? 'bw-ask' : 'bw-new'} />}</button>
      </nav>
      {(sheet || menu || widget) && <Layer><div className="ph-b-back" onClick={closeSheets} />
      {sheet && <div className="ph-b-sheet"><TabList tabs={tabs} active={active} name={tabName} offered={offered}
        onSelect={t => { setSheet(false); v.setOffers([]); v.select(t); }} onClose={t => send({ type: 'close', id: t })}
        onNew={() => { setSheet(false); send({ type: 'new', url: 'about:blank' }); }} onDone={() => setSheet(false)} /></div>}
      {widget?.kind === 'select' && <div className="ph-b-sheet" role="listbox" aria-label="Choices of the select box">
        {widget.options.map((o, i) => <div key={i}>
          {o.group && (i === 0 || widget.options[i - 1].group !== o.group) && <div className="bw-optgroup">{o.group}</div>}
          <button role="option" aria-selected={i === widget.selectedIndex} disabled={o.disabled} className={i === widget.selectedIndex ? 'on' : ''} onClick={() => v.choose(i)}>{o.text || ' '}</button>
        </div>)}
      </div>}
      {widget?.kind === 'input' && <DateSheet widget={widget} onSet={v.choose} onCancel={() => v.setWidget(null)} />}
      {menu && <div className="ph-b-sheet" role="menu">
        {menu.href && <><button role="menuitem" onClick={() => void v.menuAction('open')}>Open the link in a new tab</button><button role="menuitem" onClick={() => void v.menuAction('copyLink')}>Copy the link address</button></>}
        {menu.src && <><button role="menuitem" onClick={() => void v.menuAction('openImage')}>Open the image in a new tab</button><button role="menuitem" onClick={() => void v.menuAction('copyImage')}>Copy the image address</button></>}
        {menu.selection && <button role="menuitem" onClick={() => void v.menuAction('copy')}>Copy</button>}
        <button role="menuitem" onClick={() => void v.menuAction('paste')}>Paste</button>
        <button role="menuitem" onClick={() => v.setMenu(null)}>Cancel</button>
      </div>}
      </Layer>}
    </>}
  </div>;
}

// A sheet can open under a finger that still touches the screen (a long press, a press on a select box). The end of that
// touch is a click on the sheet, so a click counts only after a touch that started on the sheet. Keys give detail 0.
function Layer({ children }: { children: ReactNode }) {
  const armed = useRef(false);
  return <div onPointerDownCapture={() => { armed.current = true; }} onClickCapture={e => { if (!armed.current && e.detail > 0) e.stopPropagation(); armed.current = false; }}>{children}</div>;
}

// The picker of a date, time or color field of the page: the phone's own picker, then Set.
function DateSheet({ widget, onSet, onCancel }: { widget: { inputType: string; value: string; min?: string; max?: string; step?: string }; onSet: (v: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(widget.value);
  return <form className="ph-b-sheet ph-b-field" onSubmit={e => { e.preventDefault(); onSet(value); }}>
    <input type={widget.inputType} value={value} min={widget.min || undefined} max={widget.max || undefined} step={widget.step || undefined} onChange={e => setValue(e.target.value)} aria-label="Value of the field" />
    <button type="button" className="btn" onClick={onCancel}>Cancel</button><button className="btn primary">Set</button>
  </form>;
}

// The browser does not run. It starts only when the user or the agent asks.
function Stopped({ v }: { v: ReturnType<typeof useBrowserView> }) {
  const s = v.state, start = () => { v.setErr(''); v.send({ type: 'start' }); };
  if (s?.starting) return <div className="ph-empty"><p><span className="bw-spin" /> The browser is starting ({s.starting.seconds} s)</p></div>;
  const failed = !!s?.error;
  return <div className="ph-empty">
    <p>{s?.unresponsive ? 'Chrome is open but did not answer.' : failed ? (s?.exited ? 'Chrome stopped by itself.' : 'The browser did not start.') : s?.suspended ? 'The browser is closed while the task is suspended.' : s?.idleStopped ? 'The browser stopped because nobody used it.' : 'The browser is not running.'}</p>
    {(v.err || failed) && <div className="banner">{v.err || s?.error}</div>}
    <button className="btn primary" onClick={start}>{failed || s?.unresponsive ? 'Retry' : 'Start the browser'}</button>
  </div>;
}
