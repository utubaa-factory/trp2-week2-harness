import { test, expect } from 'vitest';
import { changeDiff, parseChangeText } from '../src/orders/changeDiff.ts';
import { POLICY_V1, POLICY_V2 } from '../apps/halden-desk/src/policy.ts';

const HOLIDAY =
  'Our holiday returns policy starts now. Orders delivered from November 15 to December 31 get 45 days for a full refund; other orders keep 30. ' +
  'Store credit for late returns gets a 10% bonus on the credit amount, after the label fee. And finance wants to see more of the refunds: the approval limit drops to $150. Everything else stays the same.';

const { version: _v1, ...v2Values } = POLICY_V2;

test('the brief holiday change parses to policy v2 without a model', () => {
  expect(parseChangeText(HOLIDAY)).toEqual({
    holidayWindow: { fromMonthDay: '11-15', toMonthDay: '12-31', days: 45 },
    creditBonusPct: 10,
    approvalAboveCents: 15000,
  });
});

test('changeDiff merges onto the live policy and bumps its version', async () => {
  const r = await changeDiff(HOLIDAY, POLICY_V1);
  expect(r.policy).toEqual({ ...v2Values, version: '2' });
  expect(r.source).toBe('rules');
});

test('a model diff is used when it validates', async () => {
  const llm = async () => JSON.stringify({ approvalAboveCents: 10000 });
  const r = await changeDiff('Approval limit drops to $100.', POLICY_V1, llm);
  expect(r.policy.approvalAboveCents).toBe(10000);
  expect(r.source).toBe('model');
});

test('a model diff that does not validate falls back to the text rules', async () => {
  const llm = async () => JSON.stringify({ approvalAboveCents: 'abc' });
  const r = await changeDiff('the approval limit drops to $150', POLICY_V1, llm);
  expect(r).toMatchObject({ source: 'rules', policy: { approvalAboveCents: 15000 } });
});

test('a change nobody can read fails loudly instead of guessing', async () => {
  await expect(changeDiff('Please make it nicer.', POLICY_V1, async () => '{}')).rejects.toThrow(/could not/i);
});

test('a "post every refund in #channel" change sets the refund announce channel', async () => {
  expect(parseChangeText('From now on, post every refund in #approvals too.')).toEqual({ refundAnnounceChannel: '#approvals' });
  const { policy } = await changeDiff('Please share each refund to #refund-log as well.', POLICY_V1);
  expect(policy.refundAnnounceChannel).toBe('#refund-log');
  expect(policy.approvalAboveCents).toBe(POLICY_V1.approvalAboveCents);
});
