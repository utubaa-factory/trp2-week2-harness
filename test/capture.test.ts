import { test, expect } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendCapture } from '../src/frontdoor/capture.ts';

test('a capture lands in a per-day folder as one JSON file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-'));
  appendCapture(dir, { at: '2026-12-14T10:11:12.345Z', tool: 'deliver', args: { request_id: 'r1' }, ms: 3 });
  const day = join(dir, '2026-12-14');
  const files = readdirSync(day);
  expect(files).toHaveLength(1);
  expect(files[0]).toMatch(/deliver\.json$/);
  expect(JSON.parse(readFileSync(join(day, files[0]!), 'utf8'))).toMatchObject({ tool: 'deliver', args: { request_id: 'r1' } });
});

test('two captures in the same millisecond do not overwrite each other', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-'));
  const rec = { at: '2026-12-14T10:11:12.345Z', tool: 'deliver', args: {}, ms: 1 };
  appendCapture(dir, rec);
  appendCapture(dir, rec);
  expect(readdirSync(join(dir, '2026-12-14'))).toHaveLength(2);
});
