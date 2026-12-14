import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function appendJsonl(file: string, obj: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(obj) + '\n');
}
