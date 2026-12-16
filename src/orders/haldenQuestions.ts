/**
 * Interim discovery questions (Halden Trail), chosen by the persona's role. Each ≤ 500 characters.
 *
 * Attempt 1 showed each persona answers one fact per question: a question that bundles several
 * topics gets one of them back. So every question here asks about exactly one thing. The
 * persona's own suggested questions (from `view`) are asked first, word for word.
 * Answers are logged to conversations/; the approval channel is also read from them.
 */
export const QUESTIONS_BY_ROLE: Array<{ match: RegExp; questions: string[] }> = [
  {
    match: /operation|head|owner|manager/i,
    questions: [
      'What share of routine tickets should close without a person on your team?',
      'Which kinds of tickets must always come to a person rather than be decided by the software?',
      'What must the desk never do, even if a customer asks for it?',
      'When a ticket goes to a person, what should the customer be told and what should the ticket say?',
      'If a customer has more than one order, how should the desk pick the order they mean?',
      'How should the desk treat duplicate tickets from the same customer about the same item?',
      'Is there anything about returns that is not written in the policy but that you expect the desk to do?',
      'If an approval is rejected, what should the customer be told, and should the ticket be closed?',
      'What changes for returns during the holiday season?',
    ],
  },
  {
    match: /financ|account|payment/i,
    questions: [
      'Which refunds or credits need your approval before they are paid, and in which channel do we ask?',
      'Is a refund of exactly the approval limit paid without approval?',
      'How should the original shipping fee be handled in a refund?',
      'When is the return label free, and what does it cost otherwise?',
      'How should earlier partial refunds or credits on the same order change what we pay?',
      'How is a returned part of a kit priced?',
      'How is an incomplete return, with parts missing, priced?',
      'If an approval is rejected, what should happen to the ticket and the money?',
      'How do repeat refunds on the same order or item work?',
      'Is the label fee deducted once per return or once per item?',
      'Does the approval limit apply to store credit as well as refunds?',
    ],
  },
  {
    match: /support|lead|agent|service/i,
    questions: [
      'How many days does a customer have for a full refund, counted from when?',
      'How do we handle late returns?',
      'How do we handle a defective item, and for how long after delivery?',
      'How do we handle items that arrived damaged or the wrong item?',
      'How do we handle final-sale items?',
      'How do we handle a return of a gift?',
      'How do we handle a customer who wants an exchange instead of a refund?',
      'When a replacement is out of stock, what do we do instead?',
      'What should we do when a customer leaves out the order number?',
      'How should replies to customers be written and signed?',
      'How do we handle a return with missing parts or accessories?',
      'How do we price one part returned from a kit or bundle?',
      'What counts as unused or original condition?',
      'How do we handle a customer who says the item was damaged in delivery?',
    ],
  },
  {
    match: /\bit\b|tech|engineer|system/i,
    questions: [
      'Which errors do the help desk, payments and team chat return, and which should be retried?',
      'Can the same approval decision or webhook arrive twice, and how should we handle that?',
      'What must every money call include so that a retry never pays twice?',
      'How quickly must the desk answer each ticket delivery?',
      'Are payments live or test mode, and is there anything we must not call?',
      'What quirks do the payments tools have, for example limits or out-of-stock answers?',
      'How does the help desk show merged or duplicate tickets?',
    ],
  },
];

export const GENERIC_QUESTION =
  'What should a returns and refunds desk for your company always do, never do, and hand to a person? Anything the request did not mention?';

/** Of the 60 questions an order allows; leaves room for follow-ups. */
export const MAX_QUESTIONS = 56; // attempt 2 asked 35 and missed 3 of 17 requirements
