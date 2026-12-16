import { fmt } from './money.ts';
import type { Decision } from './rules.ts';

const SIGN = '\n\nHalden Trail Support';
const cite = (rules: string[]) => `(policy ${[...new Set(rules)].join(', ')})`;

/** Plain, short replies that name the clause they rest on (Ivy Chen's style). */
export const replies = {
  askForOrder: () =>
    `Thanks for getting in touch. To look into this return we need your order number, or the email address used on the order. Could you send one of them? (policy R9)${SIGN}`,
  refunded: (amount: number, rules: string[]) =>
    `We have refunded ${fmt(amount)} to your original payment method ${cite(rules)}. It can take a few days to show.${SIGN}`,
  credited: (amount: number, rules: string[]) => `We have added ${fmt(amount)} in store credit to your account ${cite(rules)}.${SIGN}`,
  offer: (credit: number, rules: string[]) =>
    `This return is outside the refund window, so we can't refund it, but we can offer ${fmt(credit)} in store credit or an exchange ${cite(rules)}. Reply with which you'd prefer.${SIGN}`,
  declined: (d: Extract<Decision, { kind: 'decline' }>) =>
    `We're sorry, but we can't accept this return: ${d.why} ${cite(d.rules)}.${SIGN}`,
  replacement: (rules: string[]) =>
    `Sorry about that. We're sending you a replacement, and a free return label for the original ${cite(rules)}.${SIGN}`,
  approvalRejected: (amount: number) =>
    `We're sorry, but this return needed approval and our team could not approve the ${fmt(amount)} refund, so no refund has been made (policy R10).${SIGN}`,
  passedToTeam: () => `Thanks for letting us know. A member of our team will look at this personally and get back to you.${SIGN}`,
};
