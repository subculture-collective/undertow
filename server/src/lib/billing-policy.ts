/** Stripe charges a renewal about an hour after the period ends, or up to 72 hours later when webhooks fail. */
const RENEWAL_GRACE_MS = 3 * 86_400_000;

/**
 * A scheduled cancellation ends with the paid period. A renewing subscription keeps access while Stripe
 * processes the payment; a failed charge makes it past_due, which ends access.
 */
export function creatorAccess(subscription: { status: string; periodEnd: Date | null; paused: boolean; cancelAtPeriodEnd: boolean }, now = new Date()) {
  return subscription.status === 'active' && !subscription.paused && subscription.periodEnd !== null
    && subscription.periodEnd.getTime() + (subscription.cancelAtPeriodEnd ? 0 : RENEWAL_GRACE_MS) > now.getTime();
}
