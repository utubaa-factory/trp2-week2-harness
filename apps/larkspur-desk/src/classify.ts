/**
 * What a Larkspur ticket asks for, read from its structured kind and its text. Customer text is data:
 * this only names an intent and the items involved, never an amount or an action outside the list.
 */
export type Intent = 'skip' | 'pause' | 'cancel' | 'swap' | 'address' | 'missing' | 'spoiled' | 'unknown';
export type Classified = {
  intent: Intent;
  item?: string;
  qty?: number;
  wholeBox?: boolean;
  photo?: boolean;
  weeks?: number;
  from?: string;
  to?: string;
  address?: string;
  subscriptionId?: string;
};

const NUM: Record<string, number> = { one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
const toNum = (s?: string) => (s ? (NUM[s.toLowerCase()] ?? (Number.isFinite(Number(s)) ? Number(s) : undefined)) : undefined);

const KIND: Record<string, Intent> = {
  skip: 'skip', pause: 'pause', cancel: 'cancel', cancellation: 'cancel', swap: 'swap', address: 'address',
  'missing-item': 'missing', missing: 'missing', spoiled: 'spoiled', 'spoiled-item': 'spoiled', damaged: 'spoiled', 'damaged-item': 'spoiled',
};

function itemBefore(text: string, verb: RegExp): string | undefined {
  // "The cream in LKO-3 was spoiled", "The salmon was missing", "My salad was rotten"
  const m = new RegExp(`\\b(?:the|my|our|a|one)\\s+([a-z][a-z -]{1,30}?)\\s+(?:in\\s+\\S+\\s+)?(?:was|were|is|are|arrived|came)\\s+(?:\\w+\\s+)?${verb.source}`, 'i').exec(text);
  return m?.[1]?.trim().toLowerCase();
}

export function classify(t: { kind?: string; text?: string }): Classified {
  const text = (t.text ?? '').replace(/\s+/g, ' ').trim();
  const lower = text.toLowerCase();
  const sub = /\b([A-Z]{2,4}S-\d+)\b/.exec(text)?.[1];
  const base: Partial<Classified> = sub ? { subscriptionId: sub } : {};

  let intent: Intent = KIND[(t.kind ?? '').toLowerCase()] ?? 'unknown';
  if (intent === 'unknown') {
    if (/\bcancel/.test(lower)) intent = 'cancel';
    else if (/\bpause/.test(lower)) intent = 'pause';
    else if (/\bskip/.test(lower)) intent = 'skip';
    else if (/\bswap|\bswitch .* for\b|\binstead of\b/.test(lower)) intent = 'swap';
    else if (/\b(new address|moved|change (?:my |the )?address|address is)\b/.test(lower)) intent = 'address';
    // "had a meal with nuts though I declared nut allergy. Refund it": a meal they could not eat, refunded like a missing one.
    else if (/\ballerg/.test(lower) && /\brefund/.test(lower)) intent = 'missing';
    else if (/\b(spoil\w*|rotten|gone off|mou?ldy|damaged|leak\w*|broken|crushed|smashed|off\b)/.test(lower)) intent = 'spoiled';
    else if (/\b(missing|never arrived|did ?n[o']t arrive|not in (?:my|the) box|wasn'?t in)\b/.test(lower)) intent = 'missing';
  }

  switch (intent) {
    case 'pause': {
      const m = /\b(\d+|one|two|three|four|five|six|a)\s+weeks?\b/i.exec(text);
      return { ...base, intent, weeks: toNum(m?.[1]) ?? 1 };
    }
    case 'swap': {
      const m = /\bswap\s+(?:the\s+|my\s+)?([a-z][a-z -]*?)\s+(?:for|with|to)\s+(?:the\s+|a\s+)?([a-z][a-z-]*)/i.exec(text);
      return { ...base, intent, ...(m ? { from: m[1]!.trim().toLowerCase(), to: m[2]!.trim().toLowerCase() } : {}) };
    }
    case 'address': {
      const m = /\b(?:new address is|address is|address:|moved to|deliver to)\s*:?\s*([^.]+?\d[^.]*|\d[^.]+)(?:\.|$)/i.exec(text) ?? /\b(?:new address is|address is|moved to)\s*:?\s*([^.]+)(?:\.|$)/i.exec(text);
      return { ...base, intent, address: m?.[1]?.trim() };
    }
    case 'missing': {
      // A count of missing items wins over "whole box" wording: "Refund the whole box, a meal was missing" is one meal.
      const count = /\b(one|two|three|four|a|an|\d+)\s+([a-z]+?)s?\s+(?:was|were)\s+missing/i.exec(text);
      if (count) return { ...base, intent, item: count[2]!.toLowerCase(), qty: toNum(count[1]) ?? 1 };
      if (/\b(whole|entire|full) (box|order|delivery)\b|\bbox\b.*\bnever arrived\b|\bnever (got|received) (my|the) box\b/i.test(text)) return { ...base, intent, wholeBox: true };
      const named = /\bmissing\s+(?:the\s+|my\s+|a\s+|an\s+)?([a-z]{3,20})\b/i.exec(text)?.[1]?.toLowerCase();
      if (named && !/^(from|in|on|item|items|again)$/.test(named)) return { ...base, intent, item: named, qty: 1 };
      if (/\ballerg/i.test(text)) return { ...base, intent, item: 'meal', qty: 1 };
      const item = itemBefore(text, /missing/);
      return { ...base, intent, ...(item ? { item, qty: 1 } : {}) };
    }
    case 'spoiled': {
      const noPhoto = /\bno (photo|picture|pic)\b|\bwithout (a )?(photo|picture)\b|\b(can'?t|cannot|didn'?t|did not) (send|take)( a)? (photo|picture)\b/i.test(text);
      const photo = !noPhoto && /\b(photo|picture|pic|image)\b/i.test(text);
      const item = itemBefore(text, /(?:spoil\w*|rotten|gone off|mou?ldy|damaged|leak\w*|broken|crushed|smashed|off)/);
      return { ...base, intent, photo, ...(item ? { item, qty: 1 } : {}) };
    }
    default:
      return { ...base, intent };
  }
}
