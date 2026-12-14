import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';

export type StartSpec = {
  productId: string;
  version: string;
  /** Working directory of the app version. */
  dir: string;
  /** Entry file inside `dir`; `.ts` files run through tsx. */
  entry: string;
  env: Record<string, string>;
  healthTimeoutMs?: number;
};

type Running = { child: ChildProcess; port: number; exited: boolean };

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/**
 * Runs app versions as child Node processes on local ports (design §5 C1: works the same on the
 * server and inside the Sim Hours sandbox, where Docker is not available).
 */
export class Supervisor {
  private procs = new Map<string, Running>();

  constructor(private log: (line: string) => void = (l) => process.stdout.write(l + '\n')) {}

  running(): string[] {
    return [...this.procs.entries()].filter(([, r]) => !r.exited).map(([k]) => k);
  }

  async start(spec: StartSpec): Promise<{ port: number }> {
    const key = `${spec.productId}@${spec.version}`;
    const existing = this.procs.get(key);
    if (existing && !existing.exited) return { port: existing.port };

    const port = await freePort();
    const args = spec.entry.endsWith('.ts') ? ['--import', 'tsx', spec.entry] : [spec.entry];
    const child = spawn(process.execPath, args, {
      cwd: spec.dir,
      env: { ...process.env, ...spec.env, PORT: String(port), APP_VERSION: spec.env.APP_VERSION ?? spec.version },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const run: Running = { child, port, exited: false };
    this.procs.set(key, run);
    const prefix = (buf: Buffer) => {
      for (const line of buf.toString().split('\n').filter(Boolean)) this.log(`[${key}] ${line}`);
    };
    child.stdout?.on('data', prefix);
    child.stderr?.on('data', prefix);
    child.once('exit', (code) => {
      run.exited = true;
      this.log(`[${key}] exited with code ${code}`);
    });

    const deadline = Date.now() + (spec.healthTimeoutMs ?? 20_000);
    while (Date.now() < deadline) {
      if (run.exited) {
        this.procs.delete(key);
        throw new Error(`${key} exited before becoming healthy`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) return { port };
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    await this.stop(spec.productId, spec.version);
    throw new Error(`${key} failed its health check within ${spec.healthTimeoutMs ?? 20_000} ms`);
  }

  async stop(productId: string, version: string): Promise<void> {
    const key = `${productId}@${version}`;
    const run = this.procs.get(key);
    this.procs.delete(key);
    if (!run || run.exited) return;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => run.child.kill('SIGKILL'), 5000);
      run.child.once('exit', () => {
        clearTimeout(kill);
        resolve();
      });
      run.child.kill('SIGTERM');
    });
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.procs.keys()].map((k) => {
      const [p, v] = k.split('@') as [string, string];
      return this.stop(p, v);
    }));
  }
}

