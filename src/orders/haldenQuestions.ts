/**
 * Interim discovery questions (Halden Trail), chosen by the persona's role. Each ≤ 500 characters.
 * The answers are logged to conversations/ for the record; the interim desk's rules are hand-coded
 * from the brief, so they do not change the build (Plan 2's discovery does).
 */
export const QUESTIONS_BY_ROLE: Array<{ match: RegExp; questions: string[] }> = [
  {
    match: /operation|head|owner|manager/i,
    questions: [
      'How will you judge whether the refund desk is working? What share of routine tickets should close without your team, and what must never happen?',
      'Which kinds of tickets must always come to a person rather than be decided by the software?',
    ],
  },
  {
    match: /financ|account|payment/i,
    questions: [
      'What refund or credit amount needs a person to approve it first, and is a refund exactly at that amount approved automatically?',
      'How should fees, shipping costs and earlier partial refunds be handled when we work out a refund?',
    ],
  },
  {
    match: /support|lead|agent|service/i,
    questions: [
      'Can you walk me through each return rule: windows, late returns, defects, final sale, gifts, kits and incomplete returns?',
      'How should replies to customers be written and signed, and what should we do when a customer leaves out the order number?',
    ],
  },
  {
    match: /\bit\b|tech|engineer|system/i,
    questions: [
      'Which systems does the desk use, which errors do they return, and how should we retry them?',
      'How do approvals reach us, can the same decision arrive twice, and what must every money call include?',
    ],
  },
];

export const GENERIC_QUESTION =
  'What should a returns and refunds desk for your company always do, never do, and hand to a person? Anything the request did not mention?';

export const MAX_QUESTIONS = 12;
