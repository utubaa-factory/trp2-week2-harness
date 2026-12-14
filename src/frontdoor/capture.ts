import { mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { CaptureRecord } from './tools.ts';

/** Writes `<dir>/<yyyy-mm-dd>/<iso>-<rand>-<tool>.json`. Callers pass already-redacted records. */
export function appendCapture(dir: string, rec: CaptureRecord): void {
  const day = join(dir, rec.at.slice(0, 10));
  mkdirSync(day, { recursive: true });
  const stamp = rec.at.replace(/[:.]/g, '-');
  writeFileSync(join(day, `${stamp}-${randomBytes(3).toString('hex')}-${rec.tool}.json`), JSON.stringify(rec, null, 2));
}
