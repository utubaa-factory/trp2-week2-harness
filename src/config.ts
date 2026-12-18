export type Config = {
  port: number;
  secret: string;
  anthropicApiKey?: string;
  repoUrl: string;
  stateDir: string;
  captureDir: string;
  versionsDir: string;
  recordsDir: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const secret = env.SIMHOURS_SECRET ?? '';
  if (secret.length < 8) throw new Error('SIMHOURS_SECRET is missing or too short');
  return {
    port: Number(env.PORT ?? 8130),
    secret,
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    repoUrl: env.PUBLIC_REPO_URL ?? 'https://github.com/utubaa-factory/trp2-week2-harness',
    stateDir: env.STATE_DIR ?? 'state',
    captureDir: env.CAPTURE_DIR ?? 'captures',
    versionsDir: env.VERSIONS_DIR ?? 'versions',
    recordsDir: env.RECORDS_DIR ?? '.',
  };
}
