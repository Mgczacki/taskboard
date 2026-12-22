// Requests between two paired Taskboard servers: files (peer-files.ts), local pages (peer-pages.ts) and controller
// messages (controller-link.ts). The other server checks this server's token and signature (transfer.ts peer()).
// readGate() refuses a request that came through Tailscale without a credential.
import type { IncomingMessage } from 'node:http';
import * as machines from './machines.ts';
import * as transfer from './transfer.ts';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
export function isLoopback(hostname: string) { return LOOPBACK.has(hostname.toLowerCase()); }
// The host name of a Host header, without the port
export function hostName(host = ''): string { try { return new URL(`http://${host}`).hostname; } catch { return ''; } }

// A request that a proxy such as `tailscale serve` passed on. A program on this machine can forge these headers, but
// then the gate below only asks it for more.
const PROXY_HEADERS = ['tailscale-user-login', 'tailscale-headers-info', 'tailscale-funnel-request', 'x-forwarded-for', 'x-forwarded-host'];
export const viaProxy = (req: IncomingMessage) => !isLoopback(hostName(req.headers.host)) || PROXY_HEADERS.some(h => req.headers[h] !== undefined);
export const viaFunnel = (req: IncomingMessage) => req.headers['tailscale-funnel-request'] !== undefined;

// Paired machines send the token. Another device on the tailnet gets no data.
export function readGate(req: IncomingMessage, o: { phone: boolean; token: boolean }): string | null {
  if (viaFunnel(req)) return 'Taskboard does not answer requests from the public internet.';
  if (o.phone || o.token || !viaProxy(req)) return null;
  return 'This address answers paired machines only. Open Taskboard on that machine, or use a paired machine.';
}

// Files, pages and controller messages go to an HTTPS address of the tailnet. 127.0.0.1 is for test servers.
export function requireTailnet(m: machines.Machine) {
  let url: URL;
  try { url = new URL(m.url); } catch { throw new Error(`The address of ${m.name} is not valid.`); }
  if (url.protocol === 'https:' && url.hostname.endsWith('.ts.net') || isLoopback(url.hostname) && ['http:', 'https:'].includes(url.protocol)) return;
  throw new Error(`${m.name} needs an https://<name>.<tailnet>.ts.net address for this action.`);
}

export async function call<T = any>(m: machines.Machine, path: string, body: object, timeoutMs = 15000): Promise<T> {
  requireTailnet(m);
  const signed = transfer.signedRequest(path, body);
  const r = await machines.call(m, 'POST', path, signed.payload, signed.headers, timeoutMs);
  if (r.status === 404 && typeof r.data !== 'object') throw new Error(`${m.name} does not know this action. Update Taskboard on that machine.`);
  if (r.status >= 400) {
    const text = typeof r.data?.error === 'string' ? r.data.error : `answered ${r.status}`;
    throw new Error(`${m.name}: ${text}${/not paired with this machine/.test(text) ? ` Add this machine again on ${m.name} (Settings > Machines there).` : ''}`);
  }
  return r.data;
}
