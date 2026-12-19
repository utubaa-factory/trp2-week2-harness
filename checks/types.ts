/**
 * A gate check: one rule the client gave, tested against a release before it goes live.
 * Checks live in checks/<desk>/, outside the desk app, and run against a fake world, never a real one.
 */
export type Policy = Record<string, unknown> & { version: string; changeRequests?: string[] };

export type Check = {
  /** Stable id, named in the gate record. */
  id: string;
  /** The rule as the client stated it. */
  rule: string;
  /** Matches the mold rules (verbatim discovery answers or change orders) this check covers. */
  covers: RegExp;
  /** Whether the check applies to this policy (e.g. a change-order rule only after that change). */
  applies?: (policy: Policy) => boolean;
  /** Throws when the release breaks the rule. */
  run: (policy: Policy) => Promise<void>;
};

export function expectEqual(actual: unknown, expected: unknown, what: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}
