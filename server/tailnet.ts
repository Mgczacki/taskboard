// Publishing this Taskboard for paired machines with `tailscale serve`, from a click in Settings > Machines.
// Only the tailnet can reach the address. Taskboard never runs `tailscale funnel`.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { PORT } from './config.ts';

const exec = promisify(execFile);
export const HTTPS_PORT = 8843;
const PLACES = ['/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/usr/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];
export const program = () => process.env.TASKBOARD_TAILSCALE || PLACES.find(p => existsSync(p));
// The program inside Tailscale.app is the app itself. TAILSCALE_BE_CLI makes it run as the command-line tool.
const run = async (...args: string[]) => (await exec(program()!, args, { timeout: 20000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, TAILSCALE_BE_CLI: '1' } })).stdout;
const why = (e: unknown) => String((e as { stderr?: string }).stderr || (e as Error).message || e).trim().split('\n').slice(0, 6).join(' ').slice(0, 600);

interface Serve { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>; AllowFunnel?: Record<string, boolean> }
const target = `http://127.0.0.1:${PORT}`;
// The addresses that `tailscale serve` publishes for this server, and what uses HTTPS_PORT now
export function readServe(config: Serve) {
  const urls: string[] = []; let taken = '', funnel = false;
  for (const [host, web] of Object.entries(config.Web || {})) for (const h of Object.values(web.Handlers || {})) {
    if (h.Proxy?.replace(/\/$/, '') === target) { urls.push(`https://${host.replace(/:443$/, '')}`); if (config.AllowFunnel?.[host]) funnel = true; }
    else if (host.endsWith(`:${HTTPS_PORT}`)) taken = h.Proxy || 'another program';
  }
  return { urls, taken, funnel };
}
export interface Tailnet { found: boolean; online: boolean; name?: string; urls: string[]; taken?: string; funnel?: boolean; error?: string }
export async function status(): Promise<Tailnet> {
  if (!program()) return { found: false, online: false, urls: [], error: 'Tailscale is not installed on this machine.' };
  try {
    const [s, serve] = await Promise.all([run('status', '--json', '--peers=false'), run('serve', 'status', '--json')]);
    const self = JSON.parse(s), config = JSON.parse(serve.trim() || '{}') || {};
    return { found: true, online: self.BackendState === 'Running', name: String(self.Self?.DNSName || '').replace(/\.$/, '') || undefined, ...readServe(config) };
  } catch (e) { return { found: true, online: false, urls: [], error: why(e) }; }
}
export async function publish(): Promise<Tailnet> {
  const now = await status();
  if (now.error || !now.online) throw new Error(now.error || 'Tailscale is not connected on this machine.');
  if (now.taken) throw new Error(`Port ${HTTPS_PORT} of the tailnet address already goes to ${now.taken}.`);
  if (!now.urls.length) try { await run('serve', '--bg', `--https=${HTTPS_PORT}`, target); } catch (e) { throw new Error(why(e)); }
  return status();
}
