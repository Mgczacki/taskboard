// Requests between two paired Taskboard servers: local pages (peer-pages.ts) and the user's words for the other
// controller (controller-link.ts). machines.target() finds the other server, and transfer.ts peer() checks the signature there.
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

// Paired machines send the token. The machine link (machine-link.ts) checks its requests itself and then sets the token.
// Another device on the tailnet gets no data.
export function readGate(req: IncomingMessage, o: { phone: boolean; token: boolean }): string | null {
  if (viaFunnel(req)) return 'Taskboard does not answer requests from the public internet.';
  if (o.phone || o.token || !viaProxy(req)) return null;
  return 'This address answers paired machines only. Open Taskboard on that machine, or use a paired machine.';
}

export async function call<T = any>(m: machines.Machine, path: string, body: object, timeoutMs = 15000): Promise<T> {
  if (!machines.secure(m)) throw new Error(`${m.name} needs the machine link, HTTPS or a local address for this action.`);
  const signed = transfer.signedRequest(path, body);
  const r = await machines.call(m, 'POST', path, signed.payload, signed.headers, timeoutMs);
  if (r.status === 404 && typeof r.data !== 'object') throw new Error(`${m.name} does not know this action. Update Taskboard on that machine.`);
  if (r.status >= 400) {
    const text = typeof r.data?.error === 'string' ? r.data.error : `answered ${r.status}`;
    throw new Error(`${m.name}: ${text}${/not paired with this machine/.test(text) ? ` Pair the machines again in Settings > Machine link.` : ''}`);
  }
  return r.data;
}
