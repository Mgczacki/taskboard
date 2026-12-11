// The "Status to chat" button in the Canvas toolbar (task 250). A press asks the server to build the status of every
// live task, group, account and item that waits for the user, and to give that text to the controller chat
// (server/status-to-chat.ts). The server uses the message queue of a dashboard message, so a busy controller or a draft
// in its input box does not lose the text. The toast says what happened.
import { useState } from 'react';
import type { StatusToChatResult } from '../api';

export const STATUS_TITLE = 'Put the current status of every task, group, account and item that waits for you into the controller chat. Taskboard builds the text itself.';

export function statusResultText(r: StatusToChatResult): string {
  const where = r.file ? ` The status was too long for the input box, so the chat got its path: ${r.file}` : '';
  if (r.state === 'delivered') return `Status sent to the controller chat.${where}`;
  if (r.state === 'queued') return `Status queued for the controller chat: ${(r.reason || 'the input box is not free').replace(/\.$/, '')}. Taskboard types it when the box is free.${where}`;
  return `The status did not reach the controller chat: ${r.reason || 'unknown reason'}`;
}

// One press: send, then tell the user the result. Never throws.
export async function sendStatus(send: () => Promise<StatusToChatResult>, toast: (s: string) => void): Promise<void> {
  try { toast(statusResultText(await send())); }
  catch (e) { toast(`The status did not reach the controller chat: ${(e as Error)?.message || e}`); }
}

export function StatusToChatButton({ send, toast, tight, busy: busyIn }: { send: () => Promise<StatusToChatResult>; toast: (s: string) => void; tight?: boolean; busy?: boolean }) {
  const [busyState, setBusy] = useState(false);
  const busy = busyIn ?? busyState;
  const press = async () => {
    if (busy) return;
    setBusy(true);
    try { await sendStatus(send, toast); } finally { setBusy(false); }
  };
  return <button className="btn" disabled={busy} aria-busy={busy} onClick={press} title={STATUS_TITLE} aria-label="Status to chat">{busy ? 'Sending…' : tight ? '⤴ Status' : '⤴ Status to chat'}</button>;
}
