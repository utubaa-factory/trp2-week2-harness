/**
 * The mold: the rules a product is built and checked against, each with where it came from.
 * Built by the harness from what it recorded verbatim: discovery answers, policy pages and change orders.
 * A rule's text is the source's own words; nothing is paraphrased, so a rule can be traced to its file.
 */
export type MoldSource =
  | { kind: 'answer'; persona: string; question: string }
  | { kind: 'policy_page'; page: string; updated?: string }
  | { kind: 'change_order'; order_id: string };

export type Mold = {
  product_id: string;
  client: string;
  purpose: string;
  rules: Array<{ id: string; text: string; sources: MoldSource[] }>;
  /** Answers that carried no rule (small talk, "ask me about ..."), counted so none is silently dropped. */
  not_rules: number;
};

/** Answers that only set the scene or redirect: they name no rule. */
const FILLER = /^at \d{1,2}:\d{2}:|\bask me about\b/i;

export function buildMold(o: {
  productId: string;
  client: string;
  purpose: string;
  answers: Array<{ persona_id: string; question: string; answer: string }>;
  policyPages?: Array<{ page: string; text: string; updated?: string }>;
  changeOrders?: Array<{ order_id: string; text: string }>;
}): Mold {
  const rules: Mold['rules'] = [];
  const byText = new Map<string, Mold['rules'][number]>();
  const add = (text: string, source: MoldSource, prefix: string) => {
    const t = text.trim();
    if (!t) return;
    const seen = byText.get(t);
    if (seen) return void seen.sources.push(source);
    const rule = { id: `${prefix}${rules.filter((r) => r.id.startsWith(prefix)).length + 1}`, text: t, sources: [source] };
    rules.push(rule);
    byText.set(t, rule);
  };
  let notRules = 0;
  for (const a of o.answers) {
    if (FILLER.test(a.answer.trim())) notRules++;
    else add(a.answer, { kind: 'answer', persona: a.persona_id, question: a.question }, 'R');
  }
  for (const p of o.policyPages ?? []) add(p.text, { kind: 'policy_page', page: p.page, ...(p.updated ? { updated: p.updated } : {}) }, 'P');
  for (const c of o.changeOrders ?? []) add(c.text, { kind: 'change_order', order_id: c.order_id }, 'C');
  return { product_id: o.productId, client: o.client, purpose: o.purpose, rules, not_rules: notRules };
}

/** YAML for the product repo. Every string is JSON-quoted, which YAML reads as the same string. */
export function moldYaml(m: Mold): string {
  const q = (s: string) => JSON.stringify(s);
  const lines = [
    `product_id: ${q(m.product_id)}`,
    `client: ${q(m.client)}`,
    `purpose: ${q(m.purpose)}`,
    `not_rules: ${m.not_rules}  # answers that named no rule`,
    'rules:',
  ];
  for (const r of m.rules) {
    lines.push(`  - id: ${r.id}`, `    text: ${q(r.text)}`, '    sources:');
    for (const s of r.sources) {
      if (s.kind === 'answer') lines.push(`      - { kind: answer, persona: ${q(s.persona)}, question: ${q(s.question)} }`);
      else if (s.kind === 'policy_page') lines.push(`      - { kind: policy_page, page: ${q(s.page)}${s.updated ? `, updated: ${q(s.updated)}` : ''} }`);
      else lines.push(`      - { kind: change_order, order_id: ${q(s.order_id)} }`);
    }
  }
  return `${lines.join('\n')}\n`;
}
