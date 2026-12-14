import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpWorldClient, SpendMeter, meteredLlm } from '@trp2/world';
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
const world = new McpDeskWorld(new McpWorldClient(need('WORLD_MCP_URL'), need('APP_TOKEN')));
const llm = env.ANTHROPIC_API_KEY
  ? meteredLlm(anthropicRawLlm(env.ANTHROPIC_API_KEY), new SpendMeter(env.SPEND_FILE ?? join(stateDir, 'spend.jsonl')), `halden-desk@${version} intent`)
  : undefined;

const desk = createDesk({
  world,
  policy,
  state: new DeskState(join(stateDir, 'desk.sqlite')),
  llm,
  deadlineMs: Number(env.DELIVERY_DEADLINE_MS ?? 120_000),
});

const port = Number(need('PORT'));
createDeskServer(desk, version).listen(port, '127.0.0.1', () =>
  console.log(JSON.stringify({ at: new Date().toISOString(), msg: 'halden-desk listening', version, port, policy: policy.version, model: Boolean(llm) })),
);
