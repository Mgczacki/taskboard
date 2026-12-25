// The local Tailscale program, for the machine link (server/machine-link.ts). Taskboard asks it three things:
// - the addresses of this machine on the tailnet (tailscale status --json, Self.TailscaleIPs);
// - the current address of a paired device, by its stable device ID (Peer[].ID), so a changed address does not matter;
// - who is at a remote address (tailscale whois --json): the device (Node.StableID) and the user (UserProfile.ID).
// No other service is involved: the answers come from the Tailscale daemon on this machine.
// TASKBOARD_TAILSCALE names the program (tests use a fake one). Otherwise the usual places on macOS and Linux.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);
const PLACES = ['/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/usr/bin/tailscale', '/usr/sbin/tailscale', '/snap/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

export interface Device { id: string; name: string; dns: string; user: string; addresses: string[]; online: boolean; os?: string }
export interface Status { running: boolean; self?: Device; peers: Device[]; error?: string }
export interface Who { device: string; dns: string; user: string }

export function program(): string | undefined {
  if (process.env.TASKBOARD_TAILSCALE) return process.env.TASKBOARD_TAILSCALE;
  return PLACES.find(p => existsSync(p));
}
async function ask(args: string[]): Promise<any> {
  const bin = program();
  if (!bin) throw new Error('Tailscale is not installed on this machine.');
  // The program of the macOS app is both the app and the command line. Without the variables of a terminal (a server that
  // launchd starts) it starts as the app and prints an error, not JSON. TAILSCALE_BE_CLI=1 makes it the command line.
  const { stdout } = await run(bin, args, { timeout: 8000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, TAILSCALE_BE_CLI: '1' } });
  return JSON.parse(stdout);
}
const device = (n: any): Device => ({
  id: String(n.ID || ''), name: String(n.HostName || ''), dns: String(n.DNSName || '').replace(/\.$/, ''), user: String(n.UserID ?? ''),
  addresses: Array.isArray(n.TailscaleIPs) ? n.TailscaleIPs.map(String) : [], online: n.Online !== false, os: n.OS ? String(n.OS) : undefined,
});

// The status changes slowly. One answer serves for STATUS_MS, so a burst of requests runs the program once.
const CACHE = process.env.TASKBOARD_TAILSCALE_CACHE_MS !== undefined ? Number(process.env.TASKBOARD_TAILSCALE_CACHE_MS) : undefined; // tests: 0
const STATUS_MS = CACHE ?? 10_000;
let cached: { at: number; value: Promise<Status> } | null = null;
export function status(fresh = false): Promise<Status> {
  if (!fresh && cached && Date.now() - cached.at < STATUS_MS) return cached.value;
  const value = ask(['status', '--json']).then((d): Status => {
    if (d.BackendState !== 'Running' || !d.Self) return { running: false, peers: [], error: `Tailscale is ${String(d.BackendState || 'not running').toLowerCase()}.` };
    return { running: true, self: device(d.Self), peers: Object.values(d.Peer || {}).map(device) };
  }, (e: Error): Status => ({ running: false, peers: [], error: e.message.split('\n')[0] }));
  cached = { at: Date.now(), value };
  return value;
}

// The address of a device now: by its stable ID, then by its DNS name (a device that was added again gets a new ID).
// IPv4 first, because every tailnet has it.
export async function addressOf(id: string, dns?: string): Promise<string | undefined> {
  const s = await status();
  const d = s.peers.find(p => p.id === id) || (dns ? s.peers.find(p => p.dns === dns) : undefined);
  return d?.addresses.find(a => !a.includes(':')) || d?.addresses[0];
}

// Who is at a remote address. One answer serves for WHOIS_MS; a failed answer is not kept.
const WHOIS_MS = CACHE ?? 60_000;
const who = new Map<string, { at: number; value: Promise<Who | undefined> }>();
export function whois(address: string): Promise<Who | undefined> {
  const ip = address.replace(/^::ffff:/, '');
  const c = who.get(ip);
  if (c && Date.now() - c.at < WHOIS_MS) return c.value;
  const value = ask(['whois', '--json', ip]).then((d): Who | undefined => {
    const id = d?.Node?.StableID, user = d?.UserProfile?.ID;
    return id && user !== undefined ? { device: String(id), dns: String(d.Node.Name || '').replace(/\.$/, ''), user: String(user) } : undefined;
  }, () => undefined);
  who.set(ip, { at: Date.now(), value });
  void value.then(v => { if (!v) who.delete(ip); });
  if (who.size > 256) who.delete(who.keys().next().value!);
  return value;
}

// for tests that change the fake program's answers
export function forget() { cached = null; who.clear(); }
