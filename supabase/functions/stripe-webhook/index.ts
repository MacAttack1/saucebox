// Stripe → Saucebox: desktop/web subscriptions bought through Stripe Payment Links.
// Deploy:  supabase functions deploy stripe-webhook --no-verify-jwt
// Secrets: supabase secrets set STRIPE_SECRET_KEY=sk_live_... STRIPE_WEBHOOK_SECRET=whsec_...
// Stripe → Developers → Webhooks → endpoint https://<project>.supabase.co/functions/v1/stripe-webhook
//   events: checkout.session.completed, customer.subscription.updated, customer.subscription.deleted
import Stripe from 'npm:stripe@17';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { planFromStripeSubscription, UUID_RE } from '../_shared/plan.mjs';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!, { httpClient: Stripe.createFetchHttpClient() });
const cryptoProvider = Stripe.createSubtleCryptoProvider();
const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const signature = req.headers.get('stripe-signature');
  const raw = await req.text();
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(raw, signature!, Deno.env.get('STRIPE_WEBHOOK_SECRET')!, undefined, cryptoProvider);
  } catch (err) {
    return new Response(`Bad signature: ${(err as Error).message}`, { status: 400 });
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object as Stripe.Checkout.Session;
      const userId = session.client_reference_id || '';
      if (!UUID_RE.test(userId)) return Response.json({ ok: true, ignored: 'no user id' });
      const update: Record<string, unknown> = { stripe_customer_id: typeof session.customer === 'string' ? session.customer : session.customer?.id };
      if (session.subscription) {
        const sub = await stripe.subscriptions.retrieve(typeof session.subscription === 'string' ? session.subscription : session.subscription.id);
        Object.assign(update, planFromStripeSubscription(sub));
      }
      const { error } = await admin.from('profiles').update(update).eq('id', userId);
      if (error) throw error;
    } else if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      const sub = event.data.object as Stripe.Subscription;
      const customer = typeof sub.customer === 'string' ? sub.customer : sub.customer.id;
      const { error } = await admin.from('profiles').update(planFromStripeSubscription(sub)).eq('stripe_customer_id', customer);
      if (error) throw error;
    }
  } catch (err) {
    console.error(err);
    return new Response('Server error', { status: 500 }); // Stripe retries
  }
  return Response.json({ ok: true });
});
