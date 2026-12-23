export interface DocumentLink {
  task: string;
  box: 'inbox' | 'outbox';
  path: string;
  name: string;
  kind: 'md' | 'html' | 'other';
  reviewId?: string;
  line?: number;
  heading?: string;
}

export function openDocumentLink(link: DocumentLink) {
  dispatchEvent(new CustomEvent<DocumentLink>('taskboard:document-link', { detail: link }));
}

// A path in a task terminal, as GET /api/tasks/:id/terminal-link resolves it (server/docs.ts resolveTerminalLink).
// from: the folder a relative path started at, the terminal's current folder or the task folder.
export type TerminalLink = ({ kind: 'document'; document: DocumentLink } | { kind: 'vault-document'; path: string; heading?: string } | { kind: 'local' | 'source'; path: string })
  & { line?: number; column?: number; from?: 'terminal' | 'task' };

export function openTerminalLink(link: TerminalLink) {
  if (link.kind === 'document') openDocumentLink(link.document);
  else if (link.kind === 'vault-document') dispatchEvent(new CustomEvent('taskboard:vault-document', { detail: { path: link.path, heading: link.heading } }));
  else if (link.kind === 'source') dispatchEvent(new CustomEvent('taskboard:source-file', { detail: { path: link.path, line: link.line } }));
  else void fetch('/api/open-local-file', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: link.path }) })
    .then(async response => { if (!response.ok) console.warn('Taskboard could not open', link.path, (await response.json().catch(() => ({}))).error); })
    .catch(() => console.warn('Taskboard could not open', link.path));
}

// The path of a local file from its Taskboard file address (Docs.tsx fileUrl), or '' for another address.
export function pathOfFileUrl(src: string): string {
  try {
    if (src.startsWith('/api/files/~')) return ''; // a file of another machine
    if (src.startsWith('/api/files/')) return '/' + src.slice('/api/files/'.length).split(/[?#]/)[0].split('/').map(decodeURIComponent).join('/');
    if (src.startsWith('/api/file?')) { const q = new URLSearchParams(src.slice('/api/file?'.length).split('#')[0]); return q.get('machine') ? '' : q.get('path') || ''; }
  } catch { /* not a valid address */ }
  return '';
}
