import { test, expect } from 'vitest';
import { readChanges } from '../src/changes.ts';

// The change order of run 01a28da7, verbatim.
const RUN1 = "Two changes from now: refunds for missing items over €20 need Aoife's approval in #accounts (no approval was needed below €300 before), and spoiled items with a photo are refunded to the card instead of credited. Thursday's packing cutoff moves to Tuesday 12:00.";

test('the run 1 change order: missing-item approval over EUR 20, spoiled-with-photo refunded, Thursday cutoff Tuesday 12:00', () => {
  expect(readChanges([RUN1])).toEqual({
    missingApproval: { cents: 2000, inclusive: false, channel: 'accounts' },
    spoiledWithPhoto: 'refund',
    cutoffs: { thu: 'tue 12:00' },
  });
});

test('other wordings of the same kinds of change', () => {
  expect(readChanges(['Refunds of €150 or more now need approval in #accounts.'])).toEqual({ approval: { cents: 15000, inclusive: true, channel: 'accounts' } });
  expect(readChanges(['Spoiled items are now credited again, not refunded.'])).toEqual({ spoiledWithPhoto: 'credit' });
  expect(readChanges(["Saturday's cutoff moves to Thursday 20:00 and Tuesday boxes now close Sunday 12:00."])).toEqual({ cutoffs: { sat: 'thu 20:00', tue: 'sun 12:00' } });
});

test('later change orders win over earlier ones', () => {
  expect(readChanges(['Refunds for missing items over €20 need approval in #accounts.', 'Refunds for missing items over €50 need approval in #accounts.'])).toMatchObject({ missingApproval: { cents: 5000 } });
});

test('a change it cannot read changes nothing', () => {
  expect(readChanges(['Please be extra friendly this week.'])).toEqual({});
});
