import { describe, expect, it } from 'vitest';
import { creatorAccess } from '../src/lib/billing-policy.js';

describe('Creator entitlements', () => {
  const now = new Date('2026-10-01T00:00:00Z');
  const paid = { status: 'active', periodEnd: new Date('2026-11-01T00:00:00Z'), paused: false, cancelAtPeriodEnd: false };
  it('ends a scheduled cancellation with the paid period', () => {
    const cancelling = { ...paid, cancelAtPeriodEnd: true };
    expect(creatorAccess(cancelling, now)).toBe(true);
    expect(creatorAccess(cancelling, paid.periodEnd)).toBe(false);
  });
  it('keeps access for three days after the paid period while a renewal is processed', () => {
    expect(creatorAccess(paid, new Date('2026-11-01T01:00:00Z'))).toBe(true);
    expect(creatorAccess(paid, new Date('2026-11-03T23:59:59Z'))).toBe(true);
    expect(creatorAccess(paid, new Date('2026-11-04T00:00:00Z'))).toBe(false);
    expect(creatorAccess({ ...paid, status: 'past_due' }, new Date('2026-11-01T01:00:00Z'))).toBe(false);
  });
  it.each(['past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'paused', 'trialing', 'none'])('denies %s subscriptions', (status) => {
    expect(creatorAccess({ ...paid, status }, now)).toBe(false);
  });
  it('denies paused collection and missing billing periods', () => {
    expect(creatorAccess({ ...paid, paused: true }, now)).toBe(false);
    expect(creatorAccess({ ...paid, periodEnd: null }, now)).toBe(false);
  });
});
