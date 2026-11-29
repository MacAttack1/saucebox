// Pure mapping logic shared by the billing webhooks (plain JS so it can be unit-tested with Node).
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RC_ACTIVE = new Set(['INITIAL_PURCHASE', 'RENEWAL', 'PRODUCT_CHANGE', 'UNCANCELLATION', 'NON_RENEWING_PURCHASE', 'SUBSCRIPTION_EXTENDED', 'TEMPORARY_ENTITLEMENT_GRANT']);
const RC_KEEP_UNTIL_EXPIRY = new Set(['CANCELLATION', 'BILLING_ISSUE', 'SUBSCRIPTION_PAUSED']);

/** RevenueCat webhook event → profile update (or null to ignore). */
export function planFromRevenueCat(event, entitlement = 'plus') {
  if (!event || typeof event !== 'object') return null;
  const ids = event.entitlement_ids || (event.entitlement_id ? [event.entitlement_id] : null);
  if (Array.isArray(ids) && ids.length && !ids.includes(entitlement)) return null;
  const userId = event.app_user_id;
  if (!UUID_RE.test(String(userId || ''))) return null; // anonymous RevenueCat ids are ignored
  const expires = event.expiration_at_ms ? new Date(Number(event.expiration_at_ms)).toISOString() : null;
  const source = event.store === 'PLAY_STORE' ? 'play_store' : (event.store === 'APP_STORE' || event.store === 'MAC_APP_STORE') ? 'app_store' : 'manual';
  if (RC_ACTIVE.has(event.type)) return { userId, update: { plan: 'plus', plan_expires_at: expires, plan_source: source } };
  if (RC_KEEP_UNTIL_EXPIRY.has(event.type)) return expires ? { userId, update: { plan: 'plus', plan_expires_at: expires, plan_source: source } } : null;
  if (event.type === 'EXPIRATION') return { userId, update: { plan: 'free', plan_expires_at: null, plan_source: null } };
  return null; // TEST, TRANSFER, etc.
}

/** Stripe subscription object → profile update. */
export function planFromStripeSubscription(sub) {
  if (!sub || typeof sub !== 'object') return null;
  const item = sub.items && sub.items.data && sub.items.data[0];
  const end = (item && item.current_period_end) || sub.current_period_end || null;
  const active = ['active', 'trialing', 'past_due'].includes(sub.status);
  if (!active) return { plan: 'free', plan_expires_at: null, plan_source: null };
  return { plan: 'plus', plan_expires_at: end ? new Date(end * 1000).toISOString() : null, plan_source: 'stripe' };
}

/** Constant-time string compare for shared secrets. */
export function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0 && a.length > 0;
}
