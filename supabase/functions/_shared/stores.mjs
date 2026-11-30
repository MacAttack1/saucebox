// Grocery store integrations, written as plain handlers so they can be tested with Node
// (the Supabase functions in ../kroger and ../instacart just plug in real fetch + database).

const KROGER = {
  authorize: 'https://api.kroger.com/v1/connect/oauth2/authorize',
  token: 'https://api.kroger.com/v1/connect/oauth2/token',
  api: 'https://api.kroger.com/v1',
  scopes: 'cart.basic:write product.compact',
};
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
const page = (title, msg) => new Response(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;background:#F6F1E9;color:#2A211B;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center;padding:24px}
.c{max-width:360px}h1{font-size:26px}p{color:#6b5f55;line-height:1.5}</style></head><body><div class="c"><div style="font-size:54px">🥣</div><h1>${title}</h1><p>${msg}</p></div></body></html>`,
  { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

/** How many store "units" to put in the cart for one list line. Recipe amounts like
 *  "2 cups flour" are not package counts, so only plain counts ("3 onions") are used. */
export function cartQuantity(item) {
  const q = Number(item && item.qty);
  if (!item || item.unit || !Number.isFinite(q) || q < 1) return 1;
  return Math.min(12, Math.round(q));
}

/* ---------------- Kroger ---------------- */
export function createKrogerHandler({ env, fetch: http, db, now = () => Date.now(), random = () => crypto.randomUUID() }) {
  let appToken = null; // client-credentials token for product + store search
  const basic = () => 'Basic ' + btoa(`${env.KROGER_CLIENT_ID}:${env.KROGER_CLIENT_SECRET}`);
  const redirectUri = () => env.KROGER_REDIRECT_URI;

  async function tokenRequest(params) {
    const res = await http(KROGER.token, { method: 'POST', headers: { Authorization: basic(), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error_description || data.error || 'Kroger sign-in failed'), { status: res.status });
    return data;
  }
  async function getAppToken() {
    if (appToken && appToken.expires > now() + 60000) return appToken.value;
    const t = await tokenRequest({ grant_type: 'client_credentials', scope: 'product.compact' });
    appToken = { value: t.access_token, expires: now() + (t.expires_in || 1800) * 1000 };
    return appToken.value;
  }
  async function userToken(uid, conn, force = false) {
    if (!force && conn.access_token && conn.expires_at && Date.parse(conn.expires_at) > now() + 60000) return conn.access_token;
    const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: conn.refresh_token });
    const patch = { access_token: t.access_token, refresh_token: t.refresh_token || conn.refresh_token, expires_at: new Date(now() + (t.expires_in || 1800) * 1000).toISOString() };
    await db.upsertConn(uid, patch);
    Object.assign(conn, patch);
    return conn.access_token;
  }
  async function api(path, token, init = {}) {
    const res = await http(KROGER.api + path, { ...init, headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', ...(init.headers || {}) } });
    return res;
  }

  return async function handle(req) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

    // Kroger sends the shopper back here after they approve
    if (url.pathname.endsWith('/callback')) {
      if (url.searchParams.get('error')) return page('Not connected', 'Kroger access was cancelled. You can close this page and try again in Saucebox.');
      const uid = await db.takeState(url.searchParams.get('state') || '');
      if (!uid) return page('Link expired', 'This connection link expired. Go back to Saucebox and tap Connect Kroger again.');
      try {
        const t = await tokenRequest({ grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: redirectUri() });
        await db.upsertConn(uid, { access_token: t.access_token, refresh_token: t.refresh_token, expires_at: new Date(now() + (t.expires_in || 1800) * 1000).toISOString() });
      } catch (e) { return page('Not connected', 'Kroger didn’t accept the sign-in. Go back to Saucebox and try again.'); }
      return page('Kroger connected ✓', 'Go back to Saucebox. Your grocery list can now go straight into your Kroger cart.');
    }

    if (req.method !== 'POST') return json({ error: 'not_found' }, 404);
    const uid = await db.userFromJwt((req.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''));
    if (!uid) return json({ error: 'sign_in_required' }, 401);
    const body = await req.json().catch(() => ({}));

    try {
      switch (body.action) {
        case 'start': {
          const state = random();
          await db.saveState(state, uid);
          const q = new URLSearchParams({ scope: KROGER.scopes, response_type: 'code', client_id: env.KROGER_CLIENT_ID, redirect_uri: redirectUri(), state });
          return json({ url: `${KROGER.authorize}?${q}` });
        }
        case 'status': {
          const c = await db.getConn(uid);
          return json({ connected: !!(c && c.refresh_token), locationId: (c && c.location_id) || null, locationName: (c && c.location_name) || null });
        }
        case 'locations': {
          const zip = String(body.zip || '').trim();
          if (!/^\d{5}$/.test(zip)) return json({ error: 'bad_zip' }, 400);
          const res = await api(`/locations?filter.zipCode.near=${zip}&filter.limit=10`, await getAppToken());
          const data = await res.json().catch(() => ({}));
          if (!res.ok) return json({ error: 'kroger_error' }, 502);
          return json({ locations: (data.data || []).map((l) => ({ id: l.locationId, name: l.name, chain: l.chain, address: [l.address && l.address.addressLine1, l.address && l.address.city].filter(Boolean).join(', ') })) });
        }
        case 'setLocation': {
          if (body.locationId === '' || body.locationId === null) { await db.upsertConn(uid, { location_id: null, location_name: null }); return json({ ok: true }); }
          if (!/^[A-Za-z0-9]{3,20}$/.test(String(body.locationId || ''))) return json({ error: 'bad_location' }, 400);
          await db.upsertConn(uid, { location_id: body.locationId, location_name: String(body.name || '').slice(0, 80) });
          return json({ ok: true });
        }
        case 'add': {
          const conn = await db.getConn(uid);
          if (!conn || !conn.refresh_token) return json({ error: 'not_connected' }, 409);
          const items = (Array.isArray(body.items) ? body.items : []).filter((i) => i && i.name).slice(0, 60);
          if (!items.length) return json({ error: 'no_items' }, 400);
          const modality = body.modality === 'DELIVERY' ? 'DELIVERY' : 'PICKUP';
          const appTok = await getAppToken();
          const found = [], notFound = [];
          for (let i = 0; i < items.length; i += 5) { // a few searches at a time
            await Promise.all(items.slice(i, i + 5).map(async (it) => {
              const q = new URLSearchParams({ 'filter.term': String(it.name).slice(0, 80), 'filter.limit': '1' });
              if (conn.location_id) q.set('filter.locationId', conn.location_id);
              const res = await api(`/products?${q}`, appTok);
              const data = await res.json().catch(() => ({}));
              const p = res.ok && data.data && data.data[0];
              if (p && p.upc) found.push({ name: it.name, upc: p.upc, product: p.description || it.name, quantity: cartQuantity(it) });
              else notFound.push(it.name);
            }));
          }
          if (found.length) {
            const cart = { items: found.map((f) => ({ upc: f.upc, quantity: f.quantity, modality })) };
            let tok = await userToken(uid, conn);
            let res = await api('/cart/add', tok, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cart) });
            if (res.status === 401) { tok = await userToken(uid, conn, true); res = await api('/cart/add', tok, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cart) }); }
            if (!res.ok) return json({ error: res.status === 401 ? 'not_connected' : 'kroger_error' }, res.status === 401 ? 409 : 502);
          }
          return json({ added: found.map(({ name, product, quantity }) => ({ name, product, quantity })), notFound, cartUrl: 'https://www.kroger.com/cart' });
        }
        case 'disconnect':
          await db.deleteConn(uid);
          return json({ ok: true });
        default:
          return json({ error: 'unknown_action' }, 400);
      }
    } catch (e) {
      if (e && e.status === 400 && body.action === 'add') { await db.deleteConn(uid); return json({ error: 'not_connected' }, 409); } // refresh token revoked
      return json({ error: 'server_error' }, 500);
    }
  };
}

/* ---------------- Instacart ---------------- */
const IC_UNITS = { cup: 'cup', tbsp: 'tablespoon', tsp: 'teaspoon', oz: 'ounce', 'fl oz': 'fl oz', lb: 'pound', g: 'gram', kg: 'kilogram', ml: 'milliliter', l: 'liter', qt: 'quart', pt: 'pint', gal: 'gallon', can: 'can', pkg: 'package', bunch: 'bunch', head: 'head' };

/** Our grocery items → Instacart "shopping list page" request body. */
export function buildInstacartBody({ title, items, linkback }) {
  const line_items = (items || []).filter((i) => i && i.name).slice(0, 100).map((i) => {
    const li = { name: String(i.name).slice(0, 100) };
    if (i.display_text) li.display_text = String(i.display_text).slice(0, 140);
    const q = Number(i.qty);
    if (Number.isFinite(q) && q > 0) {
      const unit = i.unit ? IC_UNITS[i.unit] : 'each';
      if (unit) li.line_item_measurements = [{ quantity: Math.round(q * 100) / 100, unit }];
    }
    return li;
  });
  const body = { title: String(title || 'Saucebox grocery list').slice(0, 100), link_type: 'shopping_list', expires_in: 30, line_items };
  if (linkback) body.landing_page_configuration = { partner_linkback_url: linkback };
  return body;
}

export function createInstacartHandler({ env, fetch: http }) {
  const base = env.INSTACART_ENV === 'development' ? 'https://connect.dev.instacart.tools' : 'https://connect.instacart.com';
  return async function handle(req) {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    if (req.method !== 'POST') return json({ error: 'not_found' }, 404);
    const body = await req.json().catch(() => ({}));
    const payload = buildInstacartBody({ title: body.title, items: body.items, linkback: env.INSTACART_LINKBACK_URL });
    if (!payload.line_items.length) return json({ error: 'no_items' }, 400);
    const res = await http(`${base}/idp/v1/products/products_link`, { method: 'POST', headers: { Authorization: 'Bearer ' + env.INSTACART_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(payload) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.products_link_url) return json({ error: 'instacart_error' }, 502);
    return json({ url: data.products_link_url });
  };
}
