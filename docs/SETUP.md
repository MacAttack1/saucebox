# Saucebox setup: accounts, families and payments

Saucebox works fully **without** any of this (recipes stay on the device). Follow these steps
when you want sign-up/login, family sharing and Saucebox Plus. Everything here has a free tier.

---

## 1. Accounts + families (Supabase, free)

1. Create a project at **supabase.com** (free plan). Pick a strong database password and save it.
2. **SQL Editor → New query** → paste all of `supabase/schema.sql` → **Run**.
   You should see "Success. No rows returned". (It's safe to run again after future updates.)
3. **Project Settings → API**: copy the **Project URL** and the **anon / publishable key**.
   Put them in `www/config.js`:
   ```js
   supabaseUrl: 'https://abcdxyz.supabase.co',
   supabaseAnonKey: 'eyJhbGciOi…',
   ```
   Never put the `service_role` key in the app.
4. **Authentication → Sign In / Providers → Email**
   - Minimum password length: **8**
   - *Confirm email*: ON for launch (OFF is fine while you test).
5. **Authentication → Email Templates**: the app asks for a code instead of opening a link,
   so add the code to two templates:
   - **Confirm signup**: add `Your Saucebox code is {{ .Token }}`
   - **Reset Password**: add `Your Saucebox reset code is {{ .Token }}`
6. **Email sending before launch.** Supabase's built-in email is only for testing (very low limits).
   Before real users, connect a free email service under **Authentication → SMTP Settings**
   (e.g. Resend or Postmark).

Upload, publish a release, and the app opens on the **sign-in screen**. People can still tap
**Use without an account**.

### How families work
- Account (top-right avatar) → **Family** → *Create* → share the 6-character **invite code**.
- Family members see each other's **shared** recipes (read-only; they can *Save a copy*).
- Each person keeps their own grocery list and meal plan.
- Share a recipe from its page (**Share with family** switch), from the editor, or with **Share all my recipes**.
- Free families hold **2 people**; Plus families hold **10** (the owner's plan decides).
  Change the numbers in `family_limit()` in `schema.sql` if you want different limits.
- Leaving a family takes your recipes with you. If the owner leaves, the next member becomes owner.
- **Delete account** is in the Account screen (both app stores require this).

---

## 2. Saucebox Plus (optional)

The rules are enforced on the server: users can't give themselves Plus. Only the billing
webhooks below can change `profiles.plan`.

### Phones: App Store + Google Play via RevenueCat (free to start)
Apple and Google require their own in-app purchase system for subscriptions inside phone apps.
1. Create the subscription products in **App Store Connect** and **Google Play Console**
   (e.g. `plus_monthly`, `plus_yearly`).
2. In **RevenueCat**: add both apps, create an entitlement called **plus**, attach the products,
   and make a **current offering** with monthly/annual packages.
3. Copy the public SDK keys into `www/config.js` → `payments.revenuecatAppleKey` / `revenuecatGoogleKey`.
4. Deploy the webhook (needs the Supabase CLI on your PC: `npm i -g supabase`):
   ```
   supabase login
   supabase link --project-ref <your-project-ref>
   supabase secrets set REVENUECAT_WEBHOOK_AUTH=<make up a long random string>
   supabase functions deploy revenuecat-webhook --no-verify-jwt
   ```
5. RevenueCat → **Integrations → Webhooks**: URL `https://<project-ref>.supabase.co/functions/v1/revenuecat-webhook`,
   Authorization header = the same random string.

### Desktop (Windows/Mac/Linux): Stripe Payment Links
1. Stripe → **Payment Links**: create monthly and yearly subscription links. Put them in
   `payments.stripeMonthlyLink` / `stripeYearlyLink`, and the **customer portal** link in `stripePortalLink`.
   The app adds the user's id to the link automatically (`client_reference_id`).
2. Deploy the webhook:
   ```
   supabase secrets set STRIPE_SECRET_KEY=sk_live_… STRIPE_WEBHOOK_SECRET=whsec_…
   supabase functions deploy stripe-webhook --no-verify-jwt
   ```
3. Stripe → **Developers → Webhooks** → add endpoint `https://<project-ref>.supabase.co/functions/v1/stripe-webhook`
   with events `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`.

### Giving someone Plus by hand
Supabase → Table Editor → `profiles` → set `plan` = `plus`, `plan_source` = `manual`,
`plan_expires_at` empty (forever) or a date.

---

## 3. Before submitting to the App Store / Google Play
- [ ] Privacy policy + terms pages online; put the links in `privacyUrl` / `termsUrl` (shown on sign-up and the Plus screen)
- [ ] Custom SMTP set up (step 1.6)
- [ ] Apple Developer Program ($99/yr) and Google Play Console ($25 once)
- [ ] App Store: signed build uploaded through Xcode/Transporter (the CI build is unsigned, for sideloading)
- [ ] Google Play: upload an **.aab** (Android App Bundle) signed with your key
- [ ] Store listings: screenshots, description, the "Data safety" / "App privacy" forms (email + recipes are collected)
- [ ] Test purchases with sandbox/test accounts, including **Restore purchases** and cancelling

Already handled in the app: in-app account deletion, guest mode (no forced sign-up),
store billing on phones, Restore purchases, auto-renew disclosure on the Plus screen.

---

## 4. Running the tests (optional, for developers)
```
cd supabase/tests
PGHOST=… PGPORT=… ./run.sh          # database permission tests (needs Postgres 15+)
node billing.test.mjs               # billing webhook logic
PGHOST=… PGPORT=… ./e2e.sh          # full app UI against a local fake Supabase (needs Playwright + Chrome)
PGHOST=… PGPORT=… ./e2e.sh --confirm
```
