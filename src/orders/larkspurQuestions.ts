/**
 * Discovery questions for Larkspur Pantry (Friday scenario, docs/larkspur-brief.md), chosen by role.
 * One topic per question (Halden attempt 1: a bundled question gets one topic answered).
 * The brief gives no rules and no examples, so these questions are where the rules come from.
 * Order matters: the first matching group wins, so "account manager" (Tomás) comes before "accounts" (Aoife).
 */
export const LARKSPUR_QUESTIONS_BY_ROLE: Array<{ match: RegExp; questions: string[] }> = [
  {
    match: /account manager|office/i,
    questions: [
      'How are small-office customers different from households for the desk?',
      'Which office requests must come to you rather than be handled by the desk?',
      'How do we recognise an office customer in our systems?',
    ],
  },
  {
    match: /accounts|financ|refund/i,
    questions: [
      'Which refunds or credits need your approval, and in which channel do we ask?',
      'Is a refund of exactly the approval limit paid without approval?',
      'Does the approval limit apply to store credit as well as card refunds?',
      'When should the desk refund the card and when should it give store credit instead?',
      'How much do we refund for a missing item?',
      'How much do we refund for a spoiled or damaged item?',
      'Is the delivery fee ever refunded, and when?',
      'How should earlier refunds or credits on the same order change what we pay?',
      'If an approval is rejected, what should happen to the money and the ticket?',
      'What should be posted in accounts when money moves?',
      'How do refunds work for office customers who pay by invoice?',
      'Is there a limit on how often one customer can get a refund or credit?',
      // Attempt 2 surfaced 6 of 7 rules. Every order carries final_sale and gift_card flags no answer has explained yet.
      'Can we refund an order marked final sale?',
      'How do we refund an order that was paid with a gift card?',
      'Do we refund the delivery and packing fee when a whole box never arrives?',
      'What do we do when a customer asks for more money back than the item cost?',
    ],
  },
  {
    match: /kitchen|packing|operation/i,
    questions: [
      'What are the packing cutoffs for each delivery day, and in which time zone?',
      'What can still be changed after the cutoff for a box, and what cannot?',
      'How should a skip be handled, and which week counts as the next box?',
      'How should a meal swap be handled, and when is a swap not allowed?',
      'How should allergens be handled when a customer asks to swap a meal or mentions an allergy?',
      'How should an address change be handled before and after the cutoff?',
      'What should the weekly packing report contain?',
      'How should the week be named in the packing report, and when is it due?',
      'What should the desk tell the kitchen, and in which channel?',
      'How do we handle a box with a missing item?',
      'How do we handle a box with spoiled or damaged items?',
      'How do time zones or daylight saving change the cutoffs?',
      // Declan, asked about missing items in attempt 2: "Ask me about the kitchen, cutoffs or what goes in a box."
      'What goes in a box?',
      'What does a meal cost, and are all meals priced the same?',
      'Which items in a box can be swapped, skipped or refunded, and which cannot?',
      'What should the packing report say about skips, pauses, swaps and address changes?',
    ],
  },
  {
    match: /care|customer|helpdesk|support/i,
    questions: [
      'Which kinds of tickets must always go to a person rather than be handled by the desk?',
      'When a ticket goes to a person, what should the desk do on the ticket and tell the customer?',
      'How should replies to customers be written and signed?',
      'Which saved replies should the desk use, and what do they say?',
      'Which ticket status should the desk set after it has handled a request?',
      'How should the desk handle duplicate tickets from the same customer about the same thing?',
      'What should the desk do when a customer does not give an order number?',
      'What must the desk never do, even if a customer asks for it?',
      'How should the desk handle a request to cancel a subscription?',
      'How should the desk handle a request to pause a subscription, and for how long?',
      'What should the customer be told when a request arrives after the cutoff?',
      'If an approval is rejected, what should the customer be told and what happens to the ticket?',
      'How should the desk handle a customer who is upset or threatens to leave?',
      'What should the desk do when a customer reports a problem more than 7 days after delivery?',
      'Where do we find the new address when a customer asks to change it but does not write it?',
    ],
  },
];

export const LARKSPUR_GENERIC_QUESTION =
  'What should a box desk for Larkspur Pantry always do, never do, and hand to a person? Anything the request did not mention?';
