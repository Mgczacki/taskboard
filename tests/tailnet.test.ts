// server/tailnet.ts with a fake program that acts like the macOS Tailscale app: it is the command line only with
// TAILSCALE_BE_CLI=1. Otherwise it prints an error text and exits with 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tailnet from '../server/tailnet.ts';

const FAKE = `#!/bin/sh
if [ "$TAILSCALE_BE_CLI" != 1 ]; then echo 'The Tailscale GUI failed to start: Cannot run Tailscale GUI.'; exit 0; fi
case "$1" in
  status) echo '{"BackendState":"Running","Self":{"ID":"nA","HostName":"a","DNSName":"a.tail.ts.net.","UserID":1,"TailscaleIPs":["100.64.0.1"]}}';;
  whois) echo '{"Node":{"StableID":"nB","Name":"b.tail.ts.net."},"UserProfile":{"ID":1}}';;
esac
`;

test('the macOS app program answers as the command line when the server has no terminal variables', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-tailnet-'));
  const before = { program: process.env.TASKBOARD_TAILSCALE, cli: process.env.TAILSCALE_BE_CLI };
  try {
    const bin = join(root, 'Tailscale'); writeFileSync(bin, FAKE); chmodSync(bin, 0o755);
    process.env.TASKBOARD_TAILSCALE = bin; delete process.env.TAILSCALE_BE_CLI;
    tailnet.forget();
    const s = await tailnet.status(true);
    assert.equal(s.error, undefined);
    assert.equal(s.running, true);
    assert.deepEqual(s.self?.addresses, ['100.64.0.1']);
    assert.deepEqual(await tailnet.whois('100.64.0.2'), { device: 'nB', dns: 'b.tail.ts.net', user: '1' });
  } finally {
    for (const [k, v] of [['TASKBOARD_TAILSCALE', before.program], ['TAILSCALE_BE_CLI', before.cli]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    tailnet.forget(); rmSync(root, { recursive: true, force: true });
  }
});
