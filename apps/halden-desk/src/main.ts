import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpWorldClient, SpendMeter, meteredLlm, type WorldClient } from '@trp2/world';
import { createDesk } from './handlers.ts';
import { createDeskServer } from './server.ts';
import { DeskState } from './state.ts';
import { PolicyConfigSchema } from './policy.ts';
import { anthropicRawLlm } from './intent.ts';
import { McpDeskWorld } from './world-adapter.ts';

/** One version of the Halden refund desk, started by the harness supervisor (env contract: design §6.4). */
const env = process.env;
const need = (k: string) => {
  const v = env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};

const version = env.APP_VERSION ?? 'dev';
const stateDir = need('STATE_DIR');
const policy = PolicyConfigSchema.parse(JSON.parse(readFileSync(need('POLICY_FILE'), 'utf8')));
// Every world answer is kept (truncated) beside the desk state: the real result shapes are evidence for the next build.
const trace = (rec: Record<string, unknown>) => {
  try {
    appendFileSync(join(stateDir, 'world-calls.jsonl'), JSON.stringify({ at: new Date().toISOString(), version, ...rec }).slice(0, 6000) + '\n');
  } catch {
    // diagnostics only
  }
};
const mcp = new McpWorldClient(need('WORLD_MCP_URL'), need('APP_TOKEN'), { timeoutMs: 15_000 });
const traced: WorldClient = {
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
const world = new McpDeskWorld(traced);
const llm = env.ANTHROPIC_API_KEY
  ? meteredLlm(anthropicRawLlm(env.ANTHROPIC_API_KEY), new SpendMeter(env.SPEND_FILE ?? join(stateDir, 'spend.jsonl')), `halden-desk@${version} intent`)
  : undefined;

const inner = createDesk({
  world,
  policy,
  state: new DeskState(join(stateDir, 'desk.sqlite')),
  llm,
  deadlineMs: Number(env.DELIVERY_DEADLINE_MS ?? 60_000),
});
const desk: typeof inner = {
  ...inner,
  handle: async (dl) => {
    trace({ delivery: dl.kind, request_id: dl.request_id, virtual_now: dl.virtual_now, payload: dl.payload });
    return inner.handle(dl);
  },
};


const port = Number(need('PORT'));
createDeskServer(desk, version).listen(port, '127.0.0.1', () =>
  console.log(JSON.stringify({ at: new Date().toISOString(), msg: 'halden-desk listening', version, port, policy: policy.version, model: Boolean(llm) })),
);
