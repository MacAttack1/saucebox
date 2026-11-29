// RevenueCat → Saucebox: keeps profiles.plan in sync with App Store / Google Play subscriptions.
// Deploy:  supabase functions deploy revenuecat-webhook --no-verify-jwt
// Secrets: supabase secrets set REVENUECAT_WEBHOOK_AUTH=<long random string>
// RevenueCat → Project → Integrations → Webhooks: URL = https://<project>.supabase.co/functions/v1/revenuecat-webhook
//          Authorization header value = the same random string
import { createClient } from 'npm:@supabase/supabase-js@2';
import { planFromRevenueCat, safeEqual } from '../_shared/plan.mjs';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const expected = Deno.env.get('REVENUECAT_WEBHOOK_AUTH') || '';
  const got = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!safeEqual(got, expected)) return new Response('Unauthorized', { status: 401 });

  let body: any;
  try { body = await req.json(); } catch { return new Response('Bad JSON', { status: 400 }); }
  const result = planFromRevenueCat(body && body.event, Deno.env.get('PLUS_ENTITLEMENT') || 'plus');
  if (!result) return Response.json({ ok: true, ignored: true });

  const { error } = await admin.from('profiles').update(result.update).eq('id', result.userId);
  if (error) { console.error(error); return new Response('DB error', { status: 500 }); } // RevenueCat retries on 5xx
  return Response.json({ ok: true });
});
