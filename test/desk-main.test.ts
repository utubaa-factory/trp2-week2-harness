import { test, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Supervisor } from '../src/deploy/supervisor.ts';
import { POLICY_V2 } from '../apps/halden-desk/src/policy.ts';

const sup = new Supervisor(() => undefined);
afterAll(() => sup.stopAll());

test('the desk entrypoint starts from env, loads its policy file and answers /health and /deliver', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-main-'));
  const policyFile = join(dir, 'policy.json');
  writeFileSync(policyFile, JSON.stringify(POLICY_V2));
  const { port } = await sup.start({
    productId: 'halden',
    version: '1.1.0',
    dir: join(import.meta.dirname, '..', 'apps', 'halden-desk'),
    entry: 'src/main.ts',
    env: { WORLD_MCP_URL: 'http://127.0.0.1:9/mcp', APP_TOKEN: 't', STATE_DIR: join(dir, 'state'), POLICY_FILE: policyFile, DELIVERY_DEADLINE_MS: '5000' },
    healthTimeoutMs: 60_000,
  });
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  expect(health).toEqual({ ok: true, version: '1.1.0', policy: '2' });

  // An unknown delivery kind is answered without touching the world.
  const res = await fetch(`http://127.0.0.1:${port}/deliver`, {
    method: 'POST',
    body: JSON.stringify({ request_id: 'r1', kind: 'something.else', payload: {} }),
  });
  expect((await res.json()).status).toBe('rejected');
}, 90_000);
