// Kroger + Instacart server logic against fake Kroger/Instacart APIs (node supabase/tests/stores.test.mjs)
import assert from 'node:assert/strict';
import { createKrogerHandler, createInstacartHandler, buildInstacartBody, cartQuantity } from '../functions/_shared/stores.mjs';
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; console.log('ok -', m); };

// ---- fake database ----
const states = new Map(); const conns = new Map();
const db = {
  userFromJwt: async (t) => (t === 'jwt-alice' ? 'alice' : null),
  saveState: async (s, uid) => states.set(s, uid),
  takeState: async (s) => { const u = states.get(s); states.delete(s); return u || null; },
  getConn: async (uid) => conns.get(uid) || null,
  upsertConn: async (uid, p) => conns.set(uid, { ...(conns.get(uid) || {}), ...p }),
  deleteConn: async (uid) => conns.delete(uid),
};
// ---- fake Kroger API ----
const calls = [];
let cartBodies = []; let failCartOnce = false; let refreshRevoked = false;
async function fakeKroger(url, init = {}) {
  calls.push({ url, init });
  const R = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  if (url.endsWith('/connect/oauth2/token')) {
    assert.equal(init.headers.Authorization, 'Basic ' + btoa('cid:secret'), 'token requests use Basic auth');
    const p = new URLSearchParams(init.body);
    if (p.get('grant_type') === 'client_credentials') return R(200, { access_token: 'app-token', expires_in: 1800 });
    if (p.get('grant_type') === 'authorization_code') return p.get('code') === 'good-code' ? R(200, { access_token: 'user-1', refresh_token: 'refresh-1', expires_in: 1800 }) : R(400, { error: 'invalid_grant' });
    if (p.get('grant_type') === 'refresh_token') return refreshRevoked ? R(400, { error: 'invalid_grant' }) : R(200, { access_token: 'user-2', refresh_token: 'refresh-2', expires_in: 1800 });
  }
  if (url.includes('/v1/locations')) return R(200, { data: [{ locationId: '01400943', name: 'Kroger Main St', chain: 'KROGER', address: { addressLine1: '1 Main St', city: 'Dallas' } }] });
  if (url.includes('/v1/products')) {
    const term = new URL(url).searchParams.get('filter.term');
    assert.equal(init.headers.Authorization, 'Bearer app-token');
    return term === 'dragon fruit powder' ? R(200, { data: [] }) : R(200, { data: [{ upc: { milk: '0001', onion: '0002', flour: '0003', eggs: '0004', bread: '0005' }[term] || '0009', description: 'Kroger ' + term }] });
  }
  if (url.endsWith('/v1/cart/add')) {
    if (failCartOnce) { failCartOnce = false; return new Response('', { status: 401 }); }
    cartBodies.push({ auth: init.headers.Authorization, body: JSON.parse(init.body) });
    return new Response(null, { status: 204 });
  }
  return R(404, {});
}
let clock = Date.parse('2026-11-30T12:00:00Z');
const handle = createKrogerHandler({ env: { KROGER_CLIENT_ID: 'cid', KROGER_CLIENT_SECRET: 'secret', KROGER_REDIRECT_URI: 'https://p.supabase.co/functions/v1/kroger/callback' }, fetch: fakeKroger, db, now: () => clock, random: () => 'state-123' });
const post = (body, jwt = 'jwt-alice') => handle(new Request('https://p.supabase.co/functions/v1/kroger', { method: 'POST', headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
const get = (q) => handle(new Request('https://p.supabase.co/functions/v1/kroger/callback?' + q));

ok((await post({ action: 'status' }, 'bad')).status === 401, 'requests without a Saucebox session are refused');
let r = await (await post({ action: 'start' })).json();
const au = new URL(r.url);
ok(au.origin + au.pathname === 'https://api.kroger.com/v1/connect/oauth2/authorize' && au.searchParams.get('scope') === 'cart.basic:write product.compact' && au.searchParams.get('state') === 'state-123', 'connect link goes to Kroger sign-in with cart + product access');
let html = await (await get('code=bad&state=state-123')).text();
ok(/Not connected/.test(html) && !conns.has('alice'), 'a rejected Kroger code does not connect');
await post({ action: 'start' });
html = await (await get('code=good-code&state=nope')).text();
ok(/expired/.test(html), 'an unknown state is refused (protects against forged links)');
html = await (await get('code=good-code&state=state-123')).text();
ok(/Kroger connected/.test(html) && conns.get('alice').refresh_token === 'refresh-1', 'approving on Kroger connects the account');
html = await (await get('code=good-code&state=state-123')).text();
ok(/expired/.test(html), 'a connect link only works once');
r = await (await post({ action: 'status' })).json();
ok(r.connected === true && r.locationId === null, 'status shows connected');
ok((await post({ action: 'locations', zip: '7520' })).status === 400, 'bad zip codes are rejected');
r = await (await post({ action: 'locations', zip: '75201' })).json();
ok(r.locations[0].id === '01400943' && r.locations[0].address === '1 Main St, Dallas', 'nearby stores are listed');
await post({ action: 'setLocation', locationId: '01400943', name: 'Kroger Main St' });
ok(conns.get('alice').location_id === '01400943', 'chosen store is saved');

r = await (await post({ action: 'add', items: [{ name: 'milk' }, { name: 'onion', qty: 3 }, { name: 'flour', qty: 2, unit: 'cup' }, { name: 'dragon fruit powder' }] })).json();
ok(r.added.length === 3 && r.notFound[0] === 'dragon fruit powder', 'items are matched to products; unknown ones are reported');
const cart = cartBodies[0];
ok(cart.auth === 'Bearer user-1' && cart.body.items.length === 3 && cart.body.items.every((i) => i.modality === 'PICKUP' && /^\d+$/.test(i.upc)), 'one cart call adds all matched products for pickup');
ok(cart.body.items.find((i) => i.upc === '0002').quantity === 3 && cart.body.items.find((i) => i.upc === '0003').quantity === 1, 'plain counts ("3 onions") become quantity 3; "2 cups flour" stays 1');
ok(calls.filter((c) => c.url.includes('/v1/products')).every((c) => c.url.includes('filter.locationId=01400943')), 'product search uses the chosen store');

await post({ action: 'setLocation', locationId: '' });
ok(conns.get('alice').location_id === null, 'the chosen store can be cleared (Change store)');
ok((await post({ action: 'setLocation', locationId: 'x;drop' })).status === 400, 'store ids are validated');
await post({ action: 'setLocation', locationId: '01400943', name: 'Kroger Main St' });
clock += 3600e3; // user token expired → refreshed automatically
r = await (await post({ action: 'add', items: [{ name: 'eggs' }], modality: 'DELIVERY' })).json();
ok(cartBodies[1].auth === 'Bearer user-2' && cartBodies[1].body.items[0].modality === 'DELIVERY' && conns.get('alice').refresh_token === 'refresh-2', 'expired Kroger tokens refresh; delivery works');
failCartOnce = true;
r = await (await post({ action: 'add', items: [{ name: 'bread' }] })).json();
ok(r.added.length === 1 && cartBodies.length === 3, 'a 401 from the cart retries once with a fresh token');
clock += 3600e3; refreshRevoked = true;
const res = await post({ action: 'add', items: [{ name: 'bread' }] });
ok(res.status === 409 && !conns.has('alice'), 'if the shopper revoked access, the app is told to reconnect');
refreshRevoked = false;
ok((await post({ action: 'add', items: [] })).status === 409, 'adding without a connection asks to connect');
ok(cartQuantity({ qty: 2, unit: 'cup' }) === 1 && cartQuantity({ qty: 40 }) === 12 && cartQuantity({}) === 1, 'cart quantities stay sensible');

// ---- Instacart ----
const b = buildInstacartBody({ title: 'Week of Nov 30', items: [{ name: 'chicken thighs', qty: 2, unit: 'lb', display_text: '2 lb chicken thighs' }, { name: 'onion', qty: 3 }, { name: 'garlic', qty: 4, unit: 'clove' }, { name: 'salt' }] });
ok(b.link_type === 'shopping_list' && b.line_items.length === 4, 'Instacart list has every item');
ok(JSON.stringify(b.line_items[0].line_item_measurements) === '[{"quantity":2,"unit":"pound"}]' && b.line_items[1].line_item_measurements[0].unit === 'each', 'units are translated (lb → pound, counts → each)');
ok(!b.line_items[2].line_item_measurements && !b.line_items[3].line_item_measurements, 'units Instacart may not know are left out');
let sent;
const ic = createInstacartHandler({ env: { INSTACART_API_KEY: 'ik' }, fetch: async (url, init) => { sent = { url, init }; return new Response(JSON.stringify({ products_link_url: 'https://www.instacart.com/store/shopping_lists/1' }), { status: 200 }); } });
const icr = await (await ic(new Request('https://x/functions/v1/instacart', { method: 'POST', body: JSON.stringify({ title: 'List', items: [{ name: 'milk' }] }) }))).json();
ok(icr.url.startsWith('https://www.instacart.com/') && sent.url === 'https://connect.instacart.com/idp/v1/products/products_link' && sent.init.headers.Authorization === 'Bearer ik', 'Instacart link is created with the server-side key');
console.log(`\nALL ${n} STORE CHECKS PASSED`);
