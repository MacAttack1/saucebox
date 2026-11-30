// Kroger (and Ralphs, Fry's, King Soopers, Fred Meyer, Smith's…): connect an account and add list items to the cart.
// Deploy:  supabase functions deploy kroger --no-verify-jwt   (Kroger's redirect can't carry a Supabase token;
//          every other request is checked against the user's Supabase session below)
// Secrets: supabase secrets set KROGER_CLIENT_ID=… KROGER_CLIENT_SECRET=… \
//          KROGER_REDIRECT_URI=https://<project-ref>.supabase.co/functions/v1/kroger/callback
import { createClient } from 'npm:@supabase/supabase-js@2';
import { createKrogerHandler } from '../_shared/stores.mjs';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

const db = {
  async userFromJwt(jwt: string) {
    if (!jwt) return null;
    const { data } = await admin.auth.getUser(jwt);
    return data && data.user ? data.user.id : null;
  },
  async saveState(state: string, uid: string) {
    await admin.from('oauth_states').delete().lt('created_at', new Date(Date.now() - 3600e3).toISOString());
    const { error } = await admin.from('oauth_states').insert({ state, user_id: uid, provider: 'kroger' });
    if (error) throw error;
  },
  async takeState(state: string) {
    if (!state) return null;
    const { data } = await admin.from('oauth_states').delete().eq('state', state).gt('created_at', new Date(Date.now() - 15 * 60e3).toISOString()).select('user_id');
    return data && data[0] ? data[0].user_id : null;
  },
  async getConn(uid: string) {
    const { data } = await admin.from('store_connections').select('*').eq('user_id', uid).eq('provider', 'kroger').maybeSingle();
    return data;
  },
  async upsertConn(uid: string, patch: Record<string, unknown>) {
    const { error } = await admin.from('store_connections').upsert({ user_id: uid, provider: 'kroger', ...patch, updated_at: new Date().toISOString() }, { onConflict: 'user_id,provider' });
    if (error) throw error;
  },
  async deleteConn(uid: string) {
    await admin.from('store_connections').delete().eq('user_id', uid).eq('provider', 'kroger');
  },
};

const handle = createKrogerHandler({ env: Deno.env.toObject(), fetch, db });
Deno.serve(handle);
