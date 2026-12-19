/**
 * Reads Larkspur change orders (the request text the harness carries into the new version's policy)
 * into policy overrides. Only these kinds are read: approval limits (all refunds, or missing-item
 * refunds), refund vs credit for spoiled items with a photo, and packing cutoffs. Anything else changes nothing.
 */
export type Limit = { cents: number; inclusive: boolean; channel?: string };
export type ChangeOverrides = {
  approval?: Limit;
  missingApproval?: Limit;
  spoiledWithPhoto?: 'refund' | 'credit';
  cutoffs?: Record<string, string>;
};

const DAY = '(mon|tue|wed|thu|fri|sat|sun)[a-z]*';

function limitIn(sentence: string): Limit | undefined {
  const m = /(over|above|more than|exceeding|of|from|at)\s+€\s?(\d+(?:[.,]\d{1,2})?)(\s+or\s+(?:more|above|over))?/i.exec(sentence);
  if (!m) return undefined;
  const cents = Math.round(Number(m[2]!.replace(',', '.')) * 100);
  const inclusive = !!m[3] || /^(of|from|at)$/i.test(m[1]!);
  const channel = /#([a-z][a-z0-9-]*)/i.exec(sentence)?.[1]?.toLowerCase();
  return { cents, inclusive, ...(channel ? { channel } : {}) };
}

export function readChanges(texts: string[]): ChangeOverrides {
  const out: ChangeOverrides = {};
  for (const text of texts) {
    // Split into clauses on sentence ends and on ", and" so each change is read on its own; drop asides in brackets.
    const clauses = text.replace(/\([^)]*\)/g, ' ').split(/(?<=[.;!])\s+|,\s*and\s+|\band\s+(?=(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b)/i);
    for (const raw of clauses) {
      const c = raw.trim();
      if (!c) continue;
      if (/approv/i.test(c) && /€/.test(c)) {
        const l = limitIn(c);
        if (l) {
          if (/missing/i.test(c)) out.missingApproval = l;
          else out.approval = l;
        }
      }
      if (/spoil|damag/i.test(c)) {
        if (/refunded to the card|refund(ed)? (to the card )?instead of (credit|credited)|not credited/i.test(c)) out.spoiledWithPhoto = 'refund';
        else if (/credited|store credit/i.test(c) && /instead of refund|not refunded|again/i.test(c)) out.spoiledWithPhoto = 'credit';
      }
      // "Thursday's packing cutoff moves to Tuesday 12:00", "Tuesday boxes now close Sunday 12:00"
      const cut =
        new RegExp(`\\b${DAY}(?:'s)?\\s+(?:packing\\s+)?cut-?off\\s+(?:moves|changes|is now|now)\\s+(?:to\\s+)?${DAY}\\s+(\\d{1,2}:\\d{2})`, 'i').exec(c) ??
        new RegExp(`\\b${DAY}\\s+boxes\\s+(?:now\\s+)?close\\s+(?:on\\s+)?${DAY}\\s+(\\d{1,2}:\\d{2})`, 'i').exec(c);
      if (cut) out.cutoffs = { ...out.cutoffs, [cut[1]!.toLowerCase()]: `${cut[2]!.toLowerCase()} ${cut[3]!.padStart(5, '0')}` };
    }
  }
  return out;
}
