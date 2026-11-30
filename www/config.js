/* Saucebox configuration. Fill these in to turn on accounts, families and payments.
   Everything here is safe to ship inside the app (these are public/publishable keys).
   Leave a value empty to keep that feature off — the app still works fully offline. */
window.SAUCEBOX_CONFIG = {
  // Supabase → Project Settings → API
  supabaseUrl: '',          // e.g. 'https://abcdxyz.supabase.co'
  supabaseAnonKey: '',      // the "anon" / "publishable" key (NOT the service_role key)

  // Saucebox Plus (subscriptions). See docs/SETUP.md → Payments.
  payments: {
    entitlement: 'plus',          // RevenueCat entitlement identifier
    revenuecatAppleKey: '',       // RevenueCat → Project → API keys → App Store (appl_…)
    revenuecatGoogleKey: '',      // RevenueCat → Project → API keys → Play Store (goog_…)
    stripeMonthlyLink: '',        // Stripe Payment Link for desktop, e.g. 'https://buy.stripe.com/…'
    stripeYearlyLink: '',
    stripePortalLink: '',         // Stripe customer portal login link (manage / cancel)
    priceMonthly: '$2.99 / month',  // shown on desktop; phones show the store's own price
    priceYearly: '$19.99 / year',
  },

  // Grocery stores (need accounts above + the server functions in supabase/functions; see docs/SETUP.md)
  stores: {
    kroger: false,      // true after deploying the "kroger" function → real add-to-cart for Kroger stores
    instacart: false,   // true after deploying the "instacart" function → whole list opens in Instacart
  },

  // Shown on the sign-up screen (required by the App Store / Play Store before launch)
  privacyUrl: '',
  termsUrl: '',
};
