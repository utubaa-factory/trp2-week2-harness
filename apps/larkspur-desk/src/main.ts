import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpWorldClient, type WorldClient } from '@trp2/world';
import { createObserverDesk, type Desk } from './observer.ts';
import { createActDesk, type LarkspurPolicy } from './act.ts';
import { LarkspurState } from './state.ts';
import { createDeskServer } from './server.ts';

/** One version of the Larkspur desk, started by the harness supervisor (same env contract as the Halden desk). */
const env = process.env;
const need = (k: string) => {
  const v = env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};

const version = env.APP_VERSION ?? 'dev';
const stateDir = need('STATE_DIR');
mkdirSync(stateDir, { recursive: true }); // the trace was lost for the first 7 tickets of run 01a28da7 because this folder did not exist
const policy = JSON.parse(readFileSync(need('POLICY_FILE'), 'utf8')) as LarkspurPolicy;
// Every world answer and every delivery is kept beside the desk state: the evidence the real desk is built from.
const trace = (rec: Record<string, unknown>) => {
  try {
    appendFileSync(join(stateDir, 'world-calls.jsonl'), JSON.stringify({ at: new Date().toISOString(), version, ...rec }).slice(0, 20000) + '\n');
  } catch {
    // diagnostics only
  }
};
const mcp = new McpWorldClient(need('WORLD_MCP_URL'), need('APP_TOKEN'), { timeoutMs: 15_000 });
const world: WorldClient = {
  async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    try {
      const result = await mcp.call<T>(tool, args);
      trace({ tool, args, result });
      return result;
    } catch (e) {
      trace({ tool, args, error: String(e) });
      throw e;
    }
  },
  tools: () => mcp.tools(),
};

const deadlineMs = Number(env.DELIVERY_DEADLINE_MS ?? 60_000) - 15_000;
const inner: Desk =
  policy.mode === 'act'
    ? createActDesk({ world, state: new LarkspurState(join(stateDir, 'desk.sqlite')), policy, deadlineMs, log: (m, x) => console.log(JSON.stringify({ at: new Date().toISOString(), msg: m, ...x })) })
    : createObserverDesk({ world, deadlineMs, policyVersion: policy.version });
const desk: Desk = {
  ...inner,
  handle: async (dl) => {
    trace({ delivery: dl.kind, request_id: dl.request_id, virtual_now: dl.virtual_now, payload: dl.payload });
    const out = await inner.handle(dl);
    trace({ answered: dl.request_id, result: out });
    return out;
  },
};

const port = Number(need('PORT'));
createDeskServer(desk, version).listen(port, '127.0.0.1', () =>
  console.log(JSON.stringify({ at: new Date().toISOString(), msg: 'larkspur-desk listening', version, port, policy: policy.version, mode: policy.mode ?? 'observe' })),
);
