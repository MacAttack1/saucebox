/* Saucebox accounts: sign up / sign in, cloud sync, families and Saucebox Plus.
   Talks to Supabase over its REST API (no SDK needed), so it works the same in the
   Android/iOS app (native HTTP), the desktop app (main-process HTTP) and a browser. */
(function (root) {
  'use strict';

  const SESSION_KEY = 'saucebox.session';
  const SYNC_KEY = 'saucebox.sync';
  const GUEST_KEY = 'saucebox.guest';
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
  const PAGE = 1000;
  const PLAN_INFO = { free: { label: 'Free', family: 2 }, plus: { label: 'Plus', family: 10 } };

  const ERRORS = {
    invalid_credentials: 'Wrong email or password.',
    'Invalid login credentials': 'Wrong email or password.',
    email_not_confirmed: 'Confirm your email first. Enter the code we sent you.',
    'Email not confirmed': 'Confirm your email first. Enter the code we sent you.',
    user_already_exists: 'That email already has an account. Sign in instead.',
    weak_password: 'Pick a stronger password (at least 8 characters).',
    over_email_send_rate_limit: 'Too many emails sent. Wait a minute and try again.',
    otp_expired: 'That code expired or is wrong. Request a new one.',
    already_in_family: 'You’re already in a family. Leave it first to join another.',
    invalid_code: 'That invite code doesn’t match any family.',
    family_full: 'That family is full. The family owner can upgrade to Saucebox Plus for up to 10 people.',
    not_owner: 'Only the family owner can do that.',
    name_required: 'Enter a name.',
    not_signed_in: 'Please sign in again.',
  };

  function create(ctx) {
    const cfg = root.SAUCEBOX_CONFIG || {};
    const pay = cfg.payments || {};
    const base = String(cfg.supabaseUrl || '').replace(/\/+$/, '');
    const anonKey = cfg.supabaseAnonKey || '';
    const { $, $$, esc, toast, loading, ask, openSheet, closeSheet, Platform } = ctx;
    const enabled = !!(base && anonKey && Platform.canCallApis && !root.claude);

    let session = load(SESSION_KEY, null);
    let profile = null;
    let family = null;
    let rcEntitled = false;
    const sync = { pending: [], deleted: [], udDirty: false, udSeen: 0, ...load(SYNC_KEY, {}) };
    let pulling = false, flushing = false, flushTimer = null, udTimer = null, pollTimer = null;

    function load(k, d) { try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v == null ? d : v; } catch (e) { return d; } }
    function store(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
    const saveSync = () => store(SYNC_KEY, sync);
    const me = () => (session && session.user && session.user.id) || null;
    const signedIn = () => !!(enabled && me());

    function friendly(e) {
      const raw = (e && (e.code || e.message)) || '';
      for (const [k, v] of Object.entries(ERRORS)) if (raw === k || raw.includes(k)) return v;
      if (e && e.offline) return 'You’re offline. Check your connection and try again.';
      return (e && e.message) || 'Something went wrong. Try again.';
    }

    /* ---------------- HTTP ---------------- */
    async function http(path, { method = 'GET', body, headers = {}, auth = true, retry = true } = {}) {
      if (auth) await ensureFresh();
      const h = { apikey: anonKey, 'Content-Type': 'application/json', Accept: 'application/json', ...headers };
      if (auth && session) h.Authorization = 'Bearer ' + session.access_token;
      let res;
      try { res = await Platform.request({ url: base + path, method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }); }
      catch (e) { throw Object.assign(new Error('offline'), { offline: true }); }
      let data = null;
      if (res.text) { try { data = JSON.parse(res.text); } catch (e) { data = res.text; } }
      if (res.status === 401 && auth && retry && session) {
        if (await refreshSession()) return http(path, { method, body, headers, auth, retry: false });
      }
      if (res.status >= 400) {
        const d = data && typeof data === 'object' ? data : {};
        const err = new Error(d.message || d.msg || d.error_description || d.error || ('HTTP ' + res.status));
        err.status = res.status;
        err.code = d.error_code || d.code || (typeof d.error === 'string' ? d.error : '');
        if (d.message && ERRORS[d.message]) err.code = d.message; // raised by our SQL functions
        throw err;
      }
      return data;
    }
    const rpc = (fn, args = {}) => http('/rest/v1/rpc/' + fn, { method: 'POST', body: args });

    /* ---------------- auth ---------------- */
    function setSession(s) {
      if (s && s.access_token) {
        session = { access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at || Math.floor(Date.now() / 1000) + (s.expires_in || 3600), user: { id: s.user.id, email: s.user.email, name: (s.user.user_metadata || {}).name || '' } };
      } else session = null;
      store(SESSION_KEY, session);
    }
    async function ensureFresh() {
      if (session && session.expires_at * 1000 - 60000 < Date.now()) await refreshSession();
    }
    let refreshing = null;
    function refreshSession() {
      if (!session) return Promise.resolve(false);
      if (refreshing) return refreshing;
      refreshing = (async () => {
        try {
          const r = await http('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: session.refresh_token }, auth: false });
          setSession(r); return true;
        } catch (e) {
          if (e.offline) return false; // keep the session; try again later
          expireSession(); return false;
        } finally { refreshing = null; }
      })();
      return refreshing;
    }
    function expireSession() {
      setSession(null); profile = null; family = null; authMode = 'signin';
      ctx.onAuthChange();
      toast('Please sign in again', 3500);
    }

    async function signUp(name, email, password) {
      const r = await http('/auth/v1/signup', { method: 'POST', auth: false, body: { email, password, data: { name } } });
      if (r && r.access_token) { setSession(r); await afterSignIn(true); return { signedIn: true }; }
      return { needsCode: true };
    }
    async function signIn(email, password) {
      const r = await http('/auth/v1/token?grant_type=password', { method: 'POST', auth: false, body: { email, password } });
      setSession(r); await afterSignIn(true);
    }
    async function verifyCode(email, token, type) {
      const tries = type === 'recovery' ? ['recovery'] : ['email', 'signup'];
      let last;
      for (const t of tries) {
        try { const r = await http('/auth/v1/verify', { method: 'POST', auth: false, body: { email, token, type: t } }); if (r && r.access_token) { setSession(r); return; } }
        catch (e) { last = e; }
      }
      throw last || new Error('otp_expired');
    }
    async function resendCode(email, type) {
      if (type === 'recovery') return http('/auth/v1/recover', { method: 'POST', auth: false, body: { email } });
      return http('/auth/v1/resend', { method: 'POST', auth: false, body: { type: 'signup', email } });
    }
    async function setPassword(password) { await http('/auth/v1/user', { method: 'PUT', body: { password } }); }

    async function signOut() {
      if (sync.pending.length || sync.deleted.length) {
        try { await flush(); } catch (e) {}
        if (sync.pending.length || sync.deleted.length) {
          if (!(await ask('Some changes haven’t synced yet (you may be offline). Sign out anyway and lose them?', 'Sign out'))) return;
        }
      }
      try { await http('/auth/v1/logout', { method: 'POST' }); } catch (e) {}
      try { const P = purchasesPlugin(); if (P && rcConfigured) await P.logOut(); } catch (e) {}
      setSession(null); profile = null; family = null; rcEntitled = false; authMode = 'signin';
      Object.assign(sync, { pending: [], deleted: [], udDirty: false, udSeen: 0, mergeUd: false }); saveSync();
      ctx.clearLocalData();           // account data lives in the cloud; don't leave it on a shared device
      store(GUEST_KEY, null);
      ctx.onAuthChange();
    }

    async function deleteAccount() {
      await rpc('delete_account');
      setSession(null); profile = null; family = null; authMode = 'signin';
      Object.assign(sync, { pending: [], deleted: [], udDirty: false, udSeen: 0, mergeUd: false }); saveSync();
      ctx.clearLocalData(); store(GUEST_KEY, null);
      ctx.onAuthChange();
    }

    async function afterSignIn(fresh) {
      store(GUEST_KEY, null);
      authMode = 'signin';
      try { await rpc('ensure_profile'); } catch (e) {}
      await Promise.all([loadProfile(), loadFamily()]).catch(() => {});
      if (fresh) { // recipes made before signing in move into the account
        ctx.state.recipes.forEach((r) => { if (!r.owner) { r.owner = me(); markPending(r.id); } });
        // grocery list + meal plan on this device get merged with the account's on the next pull
        sync.mergeUd = !!(ctx.state.grocery.length || Object.keys(ctx.state.plan || {}).length || (ctx.state.pantry || []).length);
        sync.udSeen = 0;
        saveSync();
      }
      await pull();
      setupPurchases();
      startPolling();
      ctx.onAuthChange();
    }

    /* ---------------- profile & family ---------------- */
    async function loadProfile() {
      const rows = await http(`/rest/v1/profiles?id=eq.${me()}&select=id,display_name,plan,plan_expires_at,plan_source`);
      profile = (rows && rows[0]) || { id: me(), display_name: session.user.name || '', plan: 'free' };
      return profile;
    }
    async function loadFamily() { family = await rpc('get_family'); return family; }
    function plan() {
      const p = profile && profile.plan === 'plus' && (!profile.plan_expires_at || Date.parse(profile.plan_expires_at) > Date.now());
      return p || rcEntitled ? 'plus' : 'free';
    }
    const memberName = (uid) => { if (uid === me()) return 'You'; const m = family && family.members.find((x) => x.user_id === uid); return m ? m.name : 'Family'; };

    /* ---------------- recipe sync ---------------- */
    const strip = (r) => { const { owner, familyId, updated, _video, _watched, _caption, ...data } = r; delete data.id; return data; };
    function markPending(id) { if (!sync.pending.includes(id)) sync.pending.push(id); }
    function recipeChanged(r) {
      if (!signedIn()) return;
      if (r.owner && r.owner !== me()) return;
      r.owner = me();
      markPending(r.id); saveSync(); scheduleFlush();
    }
    function recipeDeleted(r) {
      if (!signedIn() || !r) return;
      sync.pending = sync.pending.filter((x) => x !== r.id);
      if (r.owner === me()) sync.deleted.push(r.id);
      saveSync(); scheduleFlush();
    }
    function userDataChanged() {
      if (!signedIn()) return;
      sync.udDirty = true; saveSync();
      clearTimeout(udTimer); udTimer = setTimeout(pushUserData, 1200);
    }
    function scheduleFlush() { clearTimeout(flushTimer); flushTimer = setTimeout(() => flush().catch(() => {}), 800); }

    async function upsertRows(rows) {
      await http('/rest/v1/recipes?on_conflict=id', { method: 'POST', body: rows, headers: { Prefer: 'resolution=merge-duplicates,return=minimal' } });
    }
    async function flush() {
      if (!signedIn() || flushing) return;
      flushing = true;
      try {
        const byId = new Map(ctx.state.recipes.map((r) => [r.id, r]));
        const snap = sync.pending.map((id) => byId.get(id)).filter((r) => r && r.owner === me() && ID_RE.test(r.id));
        sync.pending = sync.pending.filter((id) => byId.has(id)); // drop ids of recipes that no longer exist
        for (let i = 0; i < snap.length; i += 25) {
          const batch = snap.slice(i, i + 25);
          const stamp = batch.map((r) => r.updated || 0);
          const rows = batch.map((r) => ({ id: r.id, owner_id: me(), family_id: r.familyId || null, data: strip(r) }));
          try { await upsertRows(rows); }
          catch (e) {
            if (e.offline || e.status >= 500 || e.status === 401) throw e;
            // one bad row shouldn't block the rest: send individually, re-id any that clash with someone else's
            for (const [j, row] of rows.entries()) {
              try { await upsertRows([row]); }
              catch (e2) {
                if (e2.offline) throw e2;
                if (e2.status === 403 || /row-level security|violates/i.test(e2.message)) {
                  const r = batch[j];
                  if (r.familyId && family && r.familyId !== family.id) r.familyId = null; // family changed
                  else { const old = r.id; r.id = ctx.newId(); ctx.renameRecipe(old, r.id); }
                  sync.pending.push(r.id); saveSync();
                } else console.warn('recipe sync failed', e2);
              }
            }
          }
          batch.forEach((r, j) => { if ((r.updated || 0) === stamp[j]) sync.pending = sync.pending.filter((x) => x !== r.id); });
          saveSync();
        }
        if (sync.deleted.length) {
          const ids = sync.deleted.filter((id) => ID_RE.test(id));
          for (let i = 0; i < ids.length; i += 50) {
            const part = ids.slice(i, i + 50);
            await http(`/rest/v1/recipes?id=in.(${part.map(encodeURIComponent).join(',')})`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
            sync.deleted = sync.deleted.filter((x) => !part.includes(x)); saveSync();
          }
          sync.deleted = sync.deleted.filter((id) => ID_RE.test(id)); saveSync();
        }
        if (sync.udDirty) await pushUserData();
        ctx.setSyncStatus('Synced');
      } catch (e) {
        ctx.setSyncStatus(e.offline ? 'Offline – will sync later' : 'Sync paused');
      } finally { flushing = false; }
    }

    async function fetchAllRecipes() {
      const out = [];
      for (let offset = 0; ; offset += PAGE) {
        const page = await http(`/rest/v1/recipes?select=id,owner_id,family_id,data,updated_at&order=id.asc&limit=${PAGE}&offset=${offset}`);
        if (!Array.isArray(page)) throw new Error('Bad response');
        out.push(...page);
        if (page.length < PAGE) return out;
      }
    }

    async function pull() {
      if (!signedIn() || pulling) return;
      pulling = true;
      try {
        await flush();
        const [rows, ud] = await Promise.all([fetchAllRecipes(), http('/rest/v1/user_data?select=grocery,plan,settings,pantry,updated_at').catch((e) => { if (e.offline) throw e; return []; })]);
        // recipes: server is the source of truth, except for local edits that haven't been sent yet
        const local = new Map(ctx.state.recipes.map((r) => [r.id, r]));
        const pend = new Set(sync.pending);
        const deleted = new Set(sync.deleted);
        const next = [];
        const seen = new Set();
        for (const row of rows) {
          if (deleted.has(row.id)) continue;
          seen.add(row.id);
          const remote = { ...(row.data || {}), id: row.id, owner: row.owner_id, familyId: row.family_id || null, updated: Date.parse(row.updated_at) || 0 };
          const l = local.get(row.id);
          if (l && pend.has(row.id) && row.owner_id === me()) next.push(l);
          else next.push(remote);
        }
        for (const l of ctx.state.recipes) {
          if (seen.has(l.id)) continue;
          if (pend.has(l.id) || !l.owner) { l.owner = me(); markPending(l.id); next.push(l); }
          // otherwise it was deleted on another device or unshared from the family → drop it
        }
        next.sort((a, b) => (b.created || 0) - (a.created || 0));
        const patch = { recipes: next };
        // grocery list, meal plan, settings
        const row = Array.isArray(ud) ? ud[0] : null;
        if (row && sync.mergeUd) {
          const st = ctx.state;
          const serverList = Array.isArray(row.grocery) ? row.grocery : [];
          const have = new Set(serverList.map((g) => g.id));
          patch.grocery = [...serverList, ...st.grocery.filter((g) => !have.has(g.id))];
          const sp = row.plan && typeof row.plan === 'object' ? row.plan : {};
          const merged = { ...(st.plan || {}) };
          for (const [day, meals] of Object.entries(sp)) merged[day] = { ...(merged[day] || {}), ...meals };
          patch.plan = merged;
          const sp2 = Array.isArray(row.pantry) ? row.pantry : [];
          const pk = new Set(sp2.map((x) => x.key || x.name));
          patch.pantry = [...sp2, ...(st.pantry || []).filter((x) => !pk.has(x.key || x.name))];
          if (row.settings && Object.keys(row.settings).length) patch.settings = row.settings;
          sync.udSeen = Date.parse(row.updated_at) || 0;
          sync.mergeUd = false; sync.udDirty = true;
        } else if (row) {
          const t = Date.parse(row.updated_at) || 0;
          if (!sync.udDirty && t > sync.udSeen) {
            patch.grocery = Array.isArray(row.grocery) ? row.grocery : [];
            patch.plan = row.plan && typeof row.plan === 'object' ? row.plan : {};
            patch.pantry = Array.isArray(row.pantry) ? row.pantry : [];
            if (row.settings && typeof row.settings === 'object' && Object.keys(row.settings).length) patch.settings = row.settings;
            sync.udSeen = t;
          }
        } else { sync.udDirty = true; sync.mergeUd = false; } // brand-new account: upload what's on this device
        saveSync();
        ctx.applyRemote(patch);
        if (sync.pending.length || sync.udDirty) await flush();
        ctx.setSyncStatus('Synced');
      } catch (e) {
        ctx.setSyncStatus(e.offline ? 'Offline – will sync later' : 'Sync paused');
      } finally { pulling = false; }
    }

    async function pushUserData() {
      if (!signedIn() || !sync.udDirty) return;
      const st = ctx.state;
      sync.udDirty = false; saveSync();
      try {
        const rows = await http('/rest/v1/user_data?on_conflict=user_id', { method: 'POST', body: [{ user_id: me(), grocery: st.grocery, plan: st.plan, settings: st.settings, pantry: st.pantry || [] }], headers: { Prefer: 'resolution=merge-duplicates,return=representation' } });
        const t = rows && rows[0] && Date.parse(rows[0].updated_at);
        if (t) sync.udSeen = Math.max(sync.udSeen, t);
      } catch (e) { sync.udDirty = true; if (e.offline) ctx.setSyncStatus('Offline – will sync later'); }
      saveSync();
    }

    function startPolling() {
      clearInterval(pollTimer);
      pollTimer = setInterval(() => { if (!document.hidden && signedIn()) { pull(); loadFamily().catch(() => {}); } }, 60000);
    }
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && signedIn()) { pull(); Promise.all([loadProfile(), loadFamily()]).then(() => ctx.onAuthChange(true)).catch(() => {}); }
    });
    root.addEventListener('online', () => { if (signedIn()) pull(); });

    /* ---------------- server functions (grocery stores) ---------------- */
    async function callFunction(name, body) {
      if (!/^[a-z-]+$/.test(name)) throw new Error('bad function');
      if (session) await ensureFresh();
      const h = { apikey: anonKey, 'Content-Type': 'application/json', Authorization: 'Bearer ' + (session ? session.access_token : anonKey) };
      let res;
      try { res = await Platform.request({ url: `${base}/functions/v1/${name}`, method: 'POST', headers: h, body: JSON.stringify(body || {}) }); }
      catch (e) { throw Object.assign(new Error('offline'), { offline: true }); }
      let data = null; try { data = JSON.parse(res.text || 'null'); } catch (e) {}
      if (res.status >= 400) throw Object.assign(new Error((data && data.error) || 'HTTP ' + res.status), { status: res.status, code: data && data.error });
      return data;
    }

    /* ---------------- sharing ---------------- */
    function setShared(r, on) {
      if (!signedIn() || r.owner !== me()) return;
      if (on && !family) { toast('Create or join a family first'); openAccount(); return; }
      r.familyId = on ? family.id : null;
      r.updated = Date.now();
      ctx.saveRecipe(r);
      toast(on ? `Shared with ${family.name}` : 'Only you can see this recipe now');
    }
    function shareAll() {
      if (!family) return;
      let n = 0;
      ctx.state.recipes.forEach((r) => { if (r.owner === me() && !r.familyId) { r.familyId = family.id; r.updated = Date.now(); markPending(r.id); n++; } });
      saveSync(); ctx.lsSet(); ctx.renderAll(); scheduleFlush();
      toast(n ? `Shared ${n} recipe${n === 1 ? '' : 's'} with ${family.name}` : 'All your recipes are already shared');
    }

    /* ---------------- payments (Saucebox Plus) ---------------- */
    const platformKind = Platform.kind; // android | ios | desktop | web
    const purchasesPlugin = () => ctx.cap && ctx.cap.Plugins && ctx.cap.Plugins.Purchases;
    let rcConfigured = false;
    function storeKey() { return platformKind === 'ios' ? pay.revenuecatAppleKey : platformKind === 'android' ? pay.revenuecatGoogleKey : ''; }
    function paymentsAvailable() {
      if (platformKind === 'ios' || platformKind === 'android') return !!(storeKey() && purchasesPlugin());
      return !!(pay.stripeMonthlyLink || pay.stripeYearlyLink);
    }
    async function setupPurchases() {
      const P = purchasesPlugin();
      if (!P || !storeKey() || !me()) return;
      try {
        if (!rcConfigured) { await P.configure({ apiKey: storeKey(), appUserID: me() }); rcConfigured = true; }
        else await P.logIn({ appUserID: me() });
        const info = await P.getCustomerInfo();
        rcEntitled = !!(info && info.customerInfo && info.customerInfo.entitlements && info.customerInfo.entitlements.active && info.customerInfo.entitlements.active[pay.entitlement || 'plus']);
      } catch (e) { console.warn('RevenueCat', e); }
    }
    async function waitForPlus() {
      // the store tells our server through a webhook; give it a few seconds to land
      for (let i = 0; i < 8; i++) { await loadProfile().catch(() => {}); if (profile && profile.plan === 'plus') break; await new Promise((r) => setTimeout(r, 1500)); }
      await loadFamily().catch(() => {});
    }

    async function openPaywall(reason) {
      if (!signedIn()) { toast('Sign in to get Saucebox Plus'); return; }
      const isPlus = plan() === 'plus';
      const benefits = [
        ['👨‍👩‍👧‍👦', 'Family of up to 10', `Free families hold ${PLAN_INFO.free.family} people`],
        ['🔄', 'Everything syncs', 'Recipes, plans and lists on every device'],
        ['💛', 'Support Saucebox', 'Keeps the app independent and ad-free'],
      ].map(([i, t, s]) => `<li><span class="b-ico">${i}</span><span><b>${t}</b><small>${s}</small></span></li>`).join('');
      let buttons = '';
      if (isPlus) buttons = `<p class="notice ok">You have Saucebox Plus${profile && profile.plan_expires_at ? ` · renews or ends ${new Date(profile.plan_expires_at).toLocaleDateString()}` : ''}. Thank you!</p><button class="btn wide" id="payManage">Manage subscription</button>`;
      else if (!paymentsAvailable()) buttons = `<p class="notice">Saucebox Plus is coming soon.</p>`;
      else if (platformKind === 'ios' || platformKind === 'android') buttons = `<div id="payPkgs" class="pay-pkgs"><p class="hint">Loading prices…</p></div><button class="link" id="payRestore">Restore purchases</button>`;
      else buttons = `<div class="pay-pkgs">${pay.stripeYearlyLink ? `<button class="btn primary wide" data-stripe="${esc(pay.stripeYearlyLink)}">Yearly · ${esc(pay.priceYearly || '')}</button>` : ''}${pay.stripeMonthlyLink ? `<button class="btn wide" data-stripe="${esc(pay.stripeMonthlyLink)}">Monthly · ${esc(pay.priceMonthly || '')}</button>` : ''}</div><button class="link" id="payRefresh">I’ve paid. Refresh my plan</button>`;
      const legal = [cfg.termsUrl && `<a href="${esc(cfg.termsUrl)}" target="_blank" rel="noopener">Terms</a>`, cfg.privacyUrl && `<a href="${esc(cfg.privacyUrl)}" target="_blank" rel="noopener">Privacy</a>`].filter(Boolean).join(' · ');
      openSheet('Saucebox Plus', `
        <div style="height:12px"></div>
        ${reason ? `<div class="notice">${esc(reason)}</div>` : ''}
        <h2 class="rtitle">Cook together with Plus</h2>
        <ul class="benefits">${benefits}</ul>
        ${buttons}
        <p class="hint small-print">Subscriptions renew automatically until cancelled. Cancel anytime in ${platformKind === 'ios' ? 'your Apple ID settings' : platformKind === 'android' ? 'Google Play' : 'the subscription portal'}.${legal ? ' ' + legal : ''}</p>`);
      if ($('#payManage')) $('#payManage').onclick = manageSubscription;
      if ($('#payRefresh')) $('#payRefresh').onclick = async () => { loading(true, 'Checking…'); await waitForPlus(); loading(false); ctx.onAuthChange(true); closeSheet(); toast(plan() === 'plus' ? 'Welcome to Plus! 🎉' : 'No payment found yet. It can take a minute.'); };
      $$('[data-stripe]').forEach((b) => (b.onclick = () => {
        const u = new URL(b.dataset.stripe);
        u.searchParams.set('client_reference_id', me());
        if (session.user.email) u.searchParams.set('prefilled_email', session.user.email);
        ctx.openExternal(u.toString());
      }));
      if ($('#payRestore')) $('#payRestore').onclick = restorePurchases;
      if ($('#payPkgs')) loadPackages();
    }
    async function loadPackages() {
      const P = purchasesPlugin(); const box = $('#payPkgs');
      try {
        await setupPurchases();
        const res = await P.getOfferings();
        const cur = res && (res.current || (res.offerings && res.offerings.current));
        const pkgs = (cur && cur.availablePackages) || [];
        if (!pkgs.length) { box.innerHTML = '<p class="hint">No plans are available in the store yet.</p>'; return; }
        box.innerHTML = pkgs.map((p, i) => `<button class="btn ${i ? '' : 'primary'} wide" data-pkg="${i}">${esc(p.product.title || p.identifier)} · ${esc(p.product.priceString)}</button>`).join('');
        $$('[data-pkg]', box).forEach((b) => (b.onclick = async () => {
          loading(true, 'Opening the store…');
          try {
            const r = await P.purchasePackage({ aPackage: pkgs[+b.dataset.pkg] });
            const act = r && r.customerInfo && r.customerInfo.entitlements && r.customerInfo.entitlements.active;
            rcEntitled = !!(act && act[pay.entitlement || 'plus']);
            await waitForPlus();
            loading(false); closeSheet(); ctx.onAuthChange(true);
            toast(rcEntitled ? 'Welcome to Plus! 🎉' : 'Purchase complete');
          } catch (e) {
            loading(false);
            if (!(e && (e.userCancelled || e.code === '1' || /cancel/i.test(e.message || '')))) toast('Purchase didn’t go through: ' + ((e && e.message) || 'unknown error'), 4500);
          }
        }));
      } catch (e) { box.innerHTML = '<p class="hint">Couldn’t reach the store. Try again later.</p>'; }
    }
    async function restorePurchases() {
      const P = purchasesPlugin(); if (!P) return;
      loading(true, 'Restoring…');
      try {
        await setupPurchases();
        const r = await P.restorePurchases();
        const act = r && r.customerInfo && r.customerInfo.entitlements && r.customerInfo.entitlements.active;
        rcEntitled = !!(act && act[pay.entitlement || 'plus']);
        await waitForPlus();
        loading(false); closeSheet(); ctx.onAuthChange(true);
        toast(plan() === 'plus' ? 'Plus restored 🎉' : 'No previous purchase found');
      } catch (e) { loading(false); toast('Couldn’t restore: ' + ((e && e.message) || 'error')); }
    }
    function manageSubscription() {
      const src = profile && profile.plan_source;
      if (src === 'app_store' || platformKind === 'ios') return ctx.openExternal('https://apps.apple.com/account/subscriptions');
      if (src === 'play_store' || platformKind === 'android') return ctx.openExternal('https://play.google.com/store/account/subscriptions');
      if (pay.stripePortalLink) return ctx.openExternal(pay.stripePortalLink);
      toast('Contact support to change your subscription');
    }

    /* ---------------- welcome / sign-in screen ---------------- */
    let authMode = 'signin', pendingEmail = '', codeType = 'signup';
    function renderAuth(msg) {
      const v = $('#view-auth');
      const legal = [cfg.termsUrl && `<a href="${esc(cfg.termsUrl)}" target="_blank" rel="noopener">Terms</a>`, cfg.privacyUrl && `<a href="${esc(cfg.privacyUrl)}" target="_blank" rel="noopener">Privacy Policy</a>`].filter(Boolean).join(' and ');
      let form;
      if (authMode === 'code') {
        form = `<p class="hint">We emailed a code to <b>${esc(pendingEmail)}</b>. Enter it below${codeType === 'recovery' ? ' with a new password' : ''}.</p>
          <input class="input" id="authCode" inputmode="numeric" autocomplete="one-time-code" placeholder="Code from the email" maxlength="10">
          ${codeType === 'recovery' ? '<input class="input" id="authNewPw" type="password" autocomplete="new-password" placeholder="New password (8+ characters)">' : ''}
          <button class="btn primary wide" type="submit">${codeType === 'recovery' ? 'Set new password' : 'Confirm email'}</button>
          <div class="auth-links"><button type="button" class="link" id="authResend">Send a new code</button><button type="button" class="link" data-mode="signin">Back</button></div>`;
      } else if (authMode === 'forgot') {
        form = `<p class="hint">Enter your email and we’ll send you a code to reset your password.</p>
          <input class="input" id="authEmail" type="email" autocomplete="email" placeholder="Email" value="${esc(pendingEmail)}">
          <button class="btn primary wide" type="submit">Send reset code</button>
          <div class="auth-links"><button type="button" class="link" data-mode="signin">Back to sign in</button></div>`;
      } else {
        const up = authMode === 'signup';
        form = `<div class="seg"><button type="button" class="${up ? '' : 'on'}" data-mode="signin">Sign in</button><button type="button" class="${up ? 'on' : ''}" data-mode="signup">Create account</button></div>
          ${up ? '<input class="input" id="authName" autocomplete="name" placeholder="Your name" maxlength="60">' : ''}
          <input class="input" id="authEmail" type="email" autocomplete="email" placeholder="Email" value="${esc(pendingEmail)}">
          <input class="input" id="authPw" type="password" autocomplete="${up ? 'new-password' : 'current-password'}" placeholder="${up ? 'Password (8+ characters)' : 'Password'}">
          <button class="btn primary wide" type="submit">${up ? 'Create account' : 'Sign in'}</button>
          ${up && legal ? `<p class="hint small-print">By creating an account you agree to the ${legal}.</p>` : ''}
          <div class="auth-links">${up ? '' : '<button type="button" class="link" data-mode="forgot">Forgot password?</button>'}</div>`;
      }
      v.innerHTML = `
        <div class="auth-wrap">
          <div class="auth-hero"><div class="auth-logo">🥣</div><h1>Saucebox</h1><p>Save recipes from anywhere, plan your week, and cook with your family.</p></div>
          <form class="card auth-card" id="authForm" novalidate>${msg ? `<div class="notice">${esc(msg)}</div>` : ''}${form}</form>
          <button class="link guest-link" id="authGuest">Use without an account</button>
        </div>`;
      $('#authForm').addEventListener('submit', onAuthSubmit);
      $$('[data-mode]', v).forEach((b) => (b.onclick = () => { const e = $('#authEmail'); if (e) pendingEmail = e.value.trim(); authMode = b.dataset.mode; renderAuth(); }));
      $('#authGuest').onclick = () => { store(GUEST_KEY, true); ctx.onAuthChange(); };
      if ($('#authResend')) $('#authResend').onclick = async () => { try { await resendCode(pendingEmail, codeType); toast('New code sent'); } catch (e) { toast(friendly(e), 4000); } };
    }
    async function onAuthSubmit(e) {
      e.preventDefault();
      const val = (id) => { const el = $('#' + id); return el ? el.value.trim() : ''; };
      try {
        if (authMode === 'signin' || authMode === 'signup') {
          const email = val('authEmail').toLowerCase(), pw = $('#authPw').value;
          pendingEmail = email;
          if (!/^\S+@\S+\.\S+$/.test(email)) return renderAuth('Enter a valid email address.');
          if (authMode === 'signup') {
            const name = val('authName');
            if (!name) return renderAuth('Enter your name so your family knows who you are.');
            if (pw.length < 8) return renderAuth('Use at least 8 characters for your password.');
            loading(true, 'Creating your account…');
            const r = await signUp(name, email, pw);
            loading(false);
            if (r.needsCode) { authMode = 'code'; codeType = 'signup'; renderAuth(); }
          } else {
            if (!pw) return renderAuth('Enter your password.');
            loading(true, 'Signing in…');
            try { await signIn(email, pw); }
            catch (err) { if (/not.?confirmed/i.test(err.code + err.message)) { loading(false); authMode = 'code'; codeType = 'signup'; try { await resendCode(email, 'signup'); } catch (x) {} return renderAuth('Confirm your email first. We sent you a new code.'); } throw err; }
            loading(false);
          }
        } else if (authMode === 'forgot') {
          const email = val('authEmail').toLowerCase();
          if (!/^\S+@\S+\.\S+$/.test(email)) return renderAuth('Enter a valid email address.');
          pendingEmail = email;
          loading(true, 'Sending…'); await resendCode(email, 'recovery'); loading(false);
          authMode = 'code'; codeType = 'recovery'; renderAuth();
        } else if (authMode === 'code') {
          const code = val('authCode').replace(/\s/g, '');
          if (!/^\d{6,10}$/.test(code)) return renderAuth('Enter the code from the email.');
          if (codeType === 'recovery' && $('#authNewPw').value.length < 8) return renderAuth('Use at least 8 characters for your new password.');
          loading(true, 'Checking the code…');
          await verifyCode(pendingEmail, code, codeType);
          if (codeType === 'recovery') await setPassword($('#authNewPw').value);
          await afterSignIn(true);
          loading(false);
          toast(codeType === 'recovery' ? 'Password updated' : 'Welcome to Saucebox!');
        }
      } catch (err) { loading(false); renderAuth(friendly(err)); }
    }

    /* ---------------- account & family sheet ---------------- */
    async function openAccount() {
      if (!signedIn()) { store(GUEST_KEY, null); authMode = 'signin'; ctx.onAuthChange(); return; }
      renderAccount();
      try { await Promise.all([loadProfile(), loadFamily()]); renderAccount(); ctx.onAuthChange(true); } catch (e) {}
    }
    function renderAccount() {
      const p = plan();
      const name = (profile && profile.display_name) || session.user.name || 'You';
      const isOwner = family && family.owner_id === me();
      let fam;
      if (!family) {
        fam = `<p class="hint">Share recipes with your family. Everyone keeps their own list and plan, and you all see the family’s recipes.</p>
          <div class="row"><input class="input" id="famName" placeholder="Family name, e.g. The Garcias" maxlength="60"><button class="btn primary small" id="famCreate">Create</button></div>
          <div class="or"><span>or join with an invite code</span></div>
          <div class="row"><input class="input code-input" id="famCode" placeholder="ABC123" maxlength="8" autocapitalize="characters"><button class="btn small" id="famJoin">Join</button></div>`;
      } else {
        const members = family.members.map((m) => `<li><span class="avatar sm">${esc((m.name || '?').charAt(0).toUpperCase())}</span><span class="grow">${esc(m.user_id === me() ? m.name + ' (you)' : m.name)}${m.role === 'owner' ? ' <small class="muted">· owner</small>' : ''}</span>${isOwner && m.user_id !== me() ? `<button class="x" data-remove="${esc(m.user_id)}" aria-label="Remove">✕</button>` : ''}</li>`).join('');
        const full = family.members.length >= family.limit;
        fam = `<div class="fam-head"><b>${esc(family.name)}</b><span class="muted">${family.members.length} of ${family.limit}</span></div>
          <ul class="members">${members}</ul>
          <div class="invite"><span class="muted">Invite code</span><span class="code">${esc(family.invite_code)}</span><button class="btn small" id="famShare">Share invite</button></div>
          ${full ? `<p class="notice">Your family is full.${isOwner && p !== 'plus' ? ' Upgrade to Plus for up to 10 people.' : ''}</p>` : ''}
          <div class="row wrap"><button class="btn small" id="famShareAll">Share all my recipes</button>${isOwner ? '<button class="btn small ghost" id="famNewCode">New invite code</button>' : ''}<button class="btn small ghost danger-text" id="famLeave">Leave family</button></div>`;
      }
      openSheet('Account', `
        <div class="acct-head"><span class="avatar">${esc(name.charAt(0).toUpperCase())}</span><div class="grow"><b>${esc(name)}</b><small class="muted">${esc(session.user.email || '')}</small></div><span class="plan-badge ${p}">${PLAN_INFO[p].label}</span></div>
        ${p !== 'plus' && paymentsAvailable() ? '<button class="btn primary wide" id="acctUpgrade">✨ Get Saucebox Plus</button>' : p === 'plus' ? '<button class="btn wide ghost" id="acctUpgrade">Manage Saucebox Plus</button>' : ''}
        <div class="section-h"><h3>Family</h3></div>
        <div class="card">${fam}</div>
        <div class="section-h"><h3>Account</h3></div>
        <div class="card acct-actions">
          <div class="row"><input class="input" id="acctName" value="${esc(name)}" maxlength="60" aria-label="Your name"><button class="btn small" id="acctRename">Save name</button></div>
          <button class="btn wide ghost" id="acctSignOut">Sign out</button>
          <button class="link danger" id="acctDelete">Delete account</button>
        </div>`);
      const on = (id, fn) => { const el = $('#' + id); if (el) el.onclick = fn; };
      const act = async (label, fn, ok) => { loading(true, label); try { await fn(); loading(false); if (ok) toast(ok); renderAccount(); ctx.onAuthChange(true); } catch (e) { loading(false); if (e.code === 'family_full' || /family_full/.test(e.message)) openPaywall(ERRORS.family_full); else toast(friendly(e), 4500); } };
      on('acctUpgrade', () => openPaywall());
      on('famCreate', () => { const n = $('#famName').value.trim(); if (!n) return toast('Name your family'); act('Creating…', async () => { family = await rpc('create_family', { p_name: n }); }, 'Family created. Share the invite code!'); });
      on('famJoin', () => { const c = $('#famCode').value.trim(); if (c.replace(/[^A-Za-z0-9]/g, '').length !== 6) return toast('Invite codes are 6 characters'); act('Joining…', async () => { family = await rpc('join_family', { p_code: c }); await pull(); }, 'You joined the family!'); });
      on('famShare', async () => {
        const text = `Join my family on Saucebox so we can share recipes! Open the app → Account → Family and enter code ${family.invite_code}`;
        try { if (navigator.share) { await navigator.share({ text }); return; } } catch (e) { if (e && e.name === 'AbortError') return; }
        try { await navigator.clipboard.writeText(text); toast('Invite copied. Paste it in a message.'); } catch (e) { toast('Invite code: ' + family.invite_code, 5000); }
      });
      on('famShareAll', shareAll);
      on('famNewCode', () => act('Making a new code…', async () => { family = await rpc('new_family_invite_code'); }, 'New code made. The old one stops working.'));
      on('famLeave', async () => {
        if (!(await ask(`Leave ${family.name}? Your recipes stay yours but your family won’t see them anymore, and you won’t see theirs.`, 'Leave'))) return;
        act('Leaving…', async () => { await rpc('leave_family'); family = null; await pull(); }, 'You left the family');
      });
      $$('[data-remove]').forEach((b) => (b.onclick = async () => {
        const m = family.members.find((x) => x.user_id === b.dataset.remove);
        if (!(await ask(`Remove ${m ? m.name : 'this person'} from the family?`, 'Remove'))) return;
        act('Removing…', async () => { family = await rpc('remove_family_member', { p_user: b.dataset.remove }); });
      }));
      on('acctRename', () => { const n = $('#acctName').value.trim(); if (!n) return toast('Enter a name'); act('Saving…', async () => { await http(`/rest/v1/profiles?id=eq.${me()}`, { method: 'PATCH', body: { display_name: n }, headers: { Prefer: 'return=minimal' } }); await loadProfile(); await loadFamily(); }, 'Name saved'); });
      on('acctSignOut', async () => { closeSheet(); await signOut(); });
      on('acctDelete', () => confirmDelete());
    }
    function confirmDelete() {
      openSheet('Delete account', `
        <div style="height:12px"></div>
        <p>This permanently deletes your account, your recipes, grocery list and meal plans from Saucebox’s servers. ${family ? 'You’ll leave your family; if you own it, it passes to the next member.' : ''}</p>
        ${plan() === 'plus' && (platformKind === 'ios' || platformKind === 'android' || (profile && /store/.test(profile.plan_source || ''))) ? '<p class="notice">Deleting your account doesn’t cancel a store subscription. Cancel it in your App Store or Google Play subscriptions first.</p>' : ''}
        <p class="hint">Type <b>DELETE</b> to confirm.</p>
        <input class="input" id="delConfirm" autocomplete="off" autocapitalize="characters">`,
        '<button class="btn wide danger-btn" id="delGo" disabled>Delete my account</button>');
      $('#delConfirm').oninput = (e) => { $('#delGo').disabled = e.target.value.trim().toUpperCase() !== 'DELETE'; };
      $('#delGo').onclick = async () => {
        loading(true, 'Deleting…');
        try { await deleteAccount(); loading(false); closeSheet(); toast('Your account was deleted'); }
        catch (e) { loading(false); toast(friendly(e), 4500); }
      };
    }

    /* ---------------- public API ---------------- */
    return {
      enabled,
      signedIn,
      me,
      plan,
      get family() { return family; },
      get profile() { return profile; },
      get email() { return session && session.user ? session.user.email : ''; },
      displayName() { return (profile && profile.display_name) || (session && session.user.name) || ''; },
      needsAuthScreen() { return enabled && !signedIn() && !load(GUEST_KEY, false); },
      isMine(r) { return !signedIn() || !r.owner || r.owner === me(); },
      ownerName(r) { return r.owner && r.owner !== me() ? memberName(r.owner) : ''; },
      async start() {
        if (!enabled) return;
        if (signedIn()) {
          ctx.setSyncStatus('Syncing…');
          await afterSignIn(false).catch(() => {});
        }
      },
      renderAuth, openAccount, openPaywall, setShared, shareAll, callFunction,
      recipeChanged, recipeDeleted, userDataChanged, pull, flush,
      friendly, _http: http, _sync: sync,
    };
  }

  root.SauceAccount = { create, PLAN_INFO };
})(window);
