/* Saucebox app shell: storage, platform bridges, UI. */
(function () {
  'use strict';
  const C = window.Core;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const VERSION = '1.4.0';

  /* ================= Platform ================= */
  const cap = window.Capacitor;
  const isNative = !!(cap && cap.isNativePlatform && cap.isNativePlatform());
  const isElectron = !!(window.sauceboxNative && window.sauceboxNative.isElectron);
  const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';
  const Platform = {
    kind: isElectron ? 'desktop' : isNative ? cap.getPlatform() : 'web',
    canFetch: isElectron || isNative,
    async fetchText(url) {
      if (isElectron) return window.sauceboxNative.fetchText(url);
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html,application/json;q=0.9,*/*;q=0.8' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    },
    // Generic HTTP for AI APIs. In the desktop app it goes through the main process (no CORS).
    async request({ url, method = 'GET', headers = {}, body }) {
      if (isElectron) return window.sauceboxNative.request({ url, method, headers, body });
      const res = await fetch(url, { method, headers, body });
      return { status: res.status, text: await res.text() };
    },
    // Download a video as base64 (TikTok/Instagram need the post page as Referer).
    async download(url, headers = {}) {
      const h = { 'User-Agent': MOBILE_UA, Accept: '*/*', ...headers };
      if (isElectron) { const r = await window.sauceboxNative.request({ url, headers: h, responseType: 'base64' }); if (r.status >= 400) throw new Error('HTTP ' + r.status); return { base64: r.base64, mime: (r.contentType || 'video/mp4').split(';')[0] }; }
      const Http = cap && cap.Plugins && cap.Plugins.CapacitorHttp;
      if (isNative && Http) {
        const r = await Http.request({ url, method: 'GET', headers: h, responseType: 'blob' });
        if (r.status >= 400) throw new Error('HTTP ' + r.status);
        let data = typeof r.data === 'string' ? r.data : '';
        data = data.replace(/^data:[^,]*,/, '');
        if (!data) throw new Error('Empty download');
        const ct = (r.headers && (r.headers['Content-Type'] || r.headers['content-type'])) || 'video/mp4';
        return { base64: data, mime: String(ct).split(';')[0] };
      }
      const res = await fetch(url, { headers: h });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      return { blob, mime: blob.type || 'video/mp4' };
    },
  };
  // Pages inside Claude block calls to other sites; everywhere else the AI APIs are reachable.
  Platform.canCallApis = Platform.canFetch || !window.claude;

  /* ================= State & storage ================= */
  const LS_KEY = 'saucebox.v1';
  const DEFAULT_SETTINGS = { autoAdd: true, skipStaples: true, useAI: true, planMeals: ['dinner'] };
  const state = { recipes: [], grocery: [], plan: {}, settings: { ...DEFAULT_SETTINGS }, filter: 'all', query: '', weekOffset: 0 };

  function lsGet() { try { return JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (e) { return null; } }
  function lsSet() { try { localStorage.setItem(LS_KEY, JSON.stringify({ recipes: state.recipes, grocery: state.grocery, plan: state.plan, settings: state.settings })); } catch (e) { /* quota or blocked */ } }

  // Cloud store (Claude artifact db) — per-person private data, synced across devices.
  const cloud = { db: null, uid: null, recipesCol: null, groceryDoc: null, settingsDoc: null, planDoc: null, gWriting: false, gPending: false, pWriting: false, pPending: false };

  async function initCloud() {
    if (!window.claude || !window.claude.use) return;
    try {
      const [db, user] = await Promise.all([window.claude.use('db'), window.claude.use('user')]);
      if (!db || !user) return;
      const id = await user.id();
      if (!id) return;
      cloud.db = db; cloud.uid = id;
      const base = 'data/users/' + id;
      cloud.recipesCol = db.doc(base + '/library').collection('recipes');
      cloud.groceryDoc = db.doc(base + '/grocery');
      cloud.settingsDoc = db.doc(base + '/settings');
      cloud.planDoc = db.doc(base + '/plan');
      setSync('Syncing…');
      const timer = setTimeout(() => setSync('Offline – saved on this device'), 10000);
      let firstRecipes = true;
      const local = lsGet();
      cloud.recipesCol.onSnapshot((snap) => {
        if (!snap.metadata.fromCache) { clearTimeout(timer); setSync('Synced'); }
        const list = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
        if (firstRecipes && !snap.metadata.fromCache) {
          firstRecipes = false;
          // first time on cloud: move any device-only recipes up
          if (local && local.recipes && local.recipes.length) {
            const have = new Set(list.map((r) => r.id));
            local.recipes.filter((r) => !have.has(r.id)).forEach((r) => cloudSaveRecipe(r));
          }
        }
        state.recipes = list.sort((a, b) => (b.created || 0) - (a.created || 0));
        lsSet(); renderRecipes();
      }, () => setSync('Saved on this device'));
      cloud.groceryDoc.onSnapshot((snap) => {
        if (cloud.gWriting || cloud.gPending) return; // don't clobber local edits mid-write
        if (snap.exists) { state.grocery = (snap.data().items || []).map((x) => ({ ...x })); }
        else if (!snap.metadata.fromCache && local && local.grocery && local.grocery.length) { state.grocery = local.grocery; saveGrocery(); }
        lsSet(); renderGrocery();
      }, () => {});
      cloud.planDoc.onSnapshot((snap) => {
        if (cloud.pWriting || cloud.pPending) return;
        if (snap.exists) state.plan = JSON.parse(JSON.stringify(snap.data().days || {}));
        else if (!snap.metadata.fromCache && local && local.plan && Object.keys(local.plan).length) { state.plan = local.plan; savePlan(); }
        lsSet(); renderPlan();
      }, () => {});
      cloud.settingsDoc.get().then((s) => { if (s.exists) { state.settings = { ...DEFAULT_SETTINGS, ...s.data() }; renderSettings(); renderPlan(); } }).catch(() => {});
    } catch (e) { console.warn('cloud unavailable', e); }
  }

  function setSync(t) { const b = $('#syncBadge'); b.hidden = !t; b.textContent = t === 'Synced' ? '☁︎ Synced' : t; }

  async function cloudSaveRecipe(r) {
    if (!cloud.recipesCol) return;
    const body = JSON.parse(JSON.stringify(r));
    delete body.id;
    try { await cloud.recipesCol.doc(r.id).set(body); }
    catch (e) { if (e && e.code === 'quota_exceeded') toast('Cloud storage is full — delete some recipes.'); else console.warn(e); }
  }

  function saveRecipe(r) {
    r.updated = Date.now();
    const i = state.recipes.findIndex((x) => x.id === r.id);
    if (i >= 0) state.recipes[i] = r; else state.recipes.unshift(r);
    lsSet(); renderRecipes(); renderPlan(); cloudSaveRecipe(r);
    if (Account) Account.recipeChanged(r);
  }
  function deleteRecipe(id) {
    const gone = state.recipes.find((r) => r.id === id);
    state.recipes = state.recipes.filter((r) => r.id !== id);
    if (Account) Account.recipeDeleted(gone);
    let touched = false;
    Object.values(state.plan).forEach((day) => Object.keys(day).forEach((m) => { if (day[m] && day[m].id === id) { delete day[m]; touched = true; } }));
    if (touched) savePlan();
    lsSet(); renderRecipes();
    if (cloud.recipesCol) cloud.recipesCol.doc(id).delete().catch(() => {});
  }

  let gTimer = null;
  function saveGrocery() {
    lsSet(); renderGrocery();
    if (Account) Account.userDataChanged();
    if (!cloud.groceryDoc) return;
    clearTimeout(gTimer);
    cloud.gPending = true;
    gTimer = setTimeout(flushGrocery, 500);
  }
  async function flushGrocery() {
    if (cloud.gWriting) { cloud.gPending = true; return; }
    cloud.gWriting = true; cloud.gPending = false;
    try { await cloud.groceryDoc.set({ items: state.grocery, updated: Date.now() }); } catch (e) { console.warn(e); }
    cloud.gWriting = false;
    if (cloud.gPending) flushGrocery();
  }
  let pTimer = null;
  function savePlan() {
    // keep ~10 weeks of history so the synced document stays small
    const cutoff = dateKey(addDays(new Date(), -70));
    Object.keys(state.plan).forEach((k) => { if (k < cutoff || !Object.keys(state.plan[k] || {}).length) delete state.plan[k]; });
    lsSet(); renderPlan();
    if (Account) Account.userDataChanged();
    if (!cloud.planDoc) return;
    clearTimeout(pTimer); cloud.pPending = true; pTimer = setTimeout(flushPlan, 500);
  }
  async function flushPlan() {
    if (cloud.pWriting) { cloud.pPending = true; return; }
    cloud.pWriting = true; cloud.pPending = false;
    try { await cloud.planDoc.set({ days: state.plan, updated: Date.now() }); } catch (e) { console.warn(e); }
    cloud.pWriting = false;
    if (cloud.pPending) flushPlan();
  }
  async function saveSettings() {
    lsSet();
    if (Account) Account.userDataChanged();
    if (cloud.settingsDoc) try { await cloud.settingsDoc.set({ ...state.settings }); } catch (e) {}
  }

  let Account = null; // set at boot when accounts are configured

  /* ================= AI (Claude in the web version; Gemini / OpenRouter / Ollama in the apps) ================= */
  let AI = window.SauceAI.createAI({ request: Platform.request, sample: null, sampleImages: false, canCallApis: Platform.canCallApis });
  async function initAI() {
    if (window.claude && window.claude.use) {
      try {
        const s = await window.claude.use('sample');
        if (s) {
          let images = false;
          try { const lim = await s.limits(); images = !!(lim && lim.images); } catch (e) {}
          AI = window.SauceAI.createAI({ request: Platform.request, sample: s, sampleImages: images, canCallApis: Platform.canCallApis });
        }
      } catch (e) {}
    }
    refreshAIUI();
  }
  function refreshAIUI() {
    const c = AI.caps();
    $('#photoCard').hidden = !(c.images || c.video);
    $('#aiToggleRow').hidden = !c.ready;
    $('#mediaHint').textContent = c.video === 'native'
      ? 'Save the TikTok or Reel to your phone (or screenshot it) and pick it here. AI watches the whole video, sound included.'
      : 'Pick a saved recipe video (AI looks through it frame by frame) or screenshots of a recipe, cookbook page or handwritten card.';
    renderAISettings(); renderChef();
  }

  const AI_SPEC = `Return ONLY a JSON object, no prose, in this shape:
{"title": string, "servings": number or null, "ingredients": [string], "steps": [string], "notes": string}
Rules: each ingredient is one line with its quantity and unit (e.g. "2 cups flour", "1 lb chicken thighs, diced", "salt to taste"); if no amount is given or shown, write just the ingredient; split combined lines into separate items; drop section headings, hashtags, emojis and calls to action; never invent ingredients; steps are short imperative sentences in order; if there is no recipe, return empty arrays.`;

  function normalizeAIRecipe(out) {
    if (!out || typeof out !== 'object') throw new Error('No recipe found');
    if (out.recipe && typeof out.recipe === 'object') out = out.recipe;
    return {
      title: String(out.title || 'Imported recipe').slice(0, 140),
      servings: Number(out.servings) || null,
      ingredients: (out.ingredients || []).map((x) => typeof x === 'string' ? x : [x.amount || x.quantity, x.unit, x.name || x.item].filter(Boolean).join(' ')).filter(Boolean).map(C.parseIngredient),
      steps: (out.steps || out.instructions || []).map((x) => typeof x === 'string' ? x : (x.text || '')).filter(Boolean),
      notes: String(out.notes || ''),
    };
  }

  async function aiExtract(text, images) {
    const prompt = images && images.length
      ? `Read the recipe in the attached image(s) (screenshots from recipe videos, posts, cookbooks or handwritten cards).\n${AI_SPEC}${text ? '\nExtra context from the user:\n' + text : ''}`
      : `Extract the recipe from this social media caption or pasted text.\n${AI_SPEC}\n\nTEXT:\n"""\n${text.slice(0, 12000)}\n"""`;
    return normalizeAIRecipe(await AI.generateJSON({ prompt, images: images || [] }));
  }

  /** Watch a cooking video: {youtube} | {url, referer} | {blob}. Returns a recipe draft. */
  async function watchVideo(video, caption = '') {
    const c = AI.caps();
    if (!c.video) throw Object.assign(new Error('Add a free Gemini key in Settings so AI can watch videos'), { code: 'no_video' });
    let v = video;
    if (video.youtube && c.video !== 'native') throw Object.assign(new Error('Watching YouTube needs the Gemini option in Settings'), { code: 'no_video' });
    if (video.url) {
      loading(true, 'Downloading the video…');
      try { v = await Platform.download(video.url, video.referer ? { Referer: video.referer } : {}); }
      catch (e) { loading(false); throw Object.assign(new Error('Couldn’t download that video. Save it to your device and pick it under Import → Video.'), { code: 'download' }); }
      if (v.blob) v = { blob: v.blob };
    }
    loading(true, c.video === 'native' ? 'Watching the video…' : 'Looking through the video…');
    const prompt = `Watch this cooking video${c.video === 'native' ? ' (listen to what the cook says and read any on-screen text)' : ' (these are frames from it in order; read the on-screen text and look at what is added)'} and write down the recipe.\n${AI_SPEC}${caption ? `\n\nThe post's caption, for context:\n"""\n${caption.slice(0, 4000)}\n"""` : ''}`;
    try { return normalizeAIRecipe(await AI.generateJSON({ prompt, video: v })); }
    finally { loading(false); }
  }

  function aiErrorText(e) {
    if (!e) return 'Something went wrong';
    if (e.code === 'rate_limited') return 'The free AI limit was hit. Try again in a minute.';
    if (e.code === 'bad_key') return 'The AI key was rejected. Check it in Settings.';
    if (e.code === 'no_ai') return 'Set up free AI in Settings first.';
    return e.message || 'Something went wrong';
  }

  /* ================= UI helpers ================= */
  function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms); }
  function loading(on, msg) { $('#loading').hidden = !on; if (msg) $('#loadingMsg').textContent = msg; }
  function ask(msg, yes = 'OK') {
    return new Promise((res) => {
      $('#dialogMsg').textContent = msg; $('#dialogYes').textContent = yes; $('#dialog').hidden = false;
      const done = (v) => { $('#dialog').hidden = true; $('#dialogYes').onclick = $('#dialogNo').onclick = null; res(v); };
      $('#dialogYes').onclick = () => done(true); $('#dialogNo').onclick = () => done(false);
    });
  }
  async function copyText(text, okMsg) {
    try { await navigator.clipboard.writeText(text); toast(okMsg || 'Copied'); }
    catch (e) {
      openSheet('Copy', `<p class="hint" style="margin:14px 0 8px">Select all and copy:</p><textarea class="input" rows="14" readonly>${esc(text)}</textarea>`);
      setTimeout(() => { const ta = $('#sheetBody textarea'); ta && ta.select(); }, 50);
    }
  }
  function hue(s) { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; }
  function thumbHTML(r, cls = 'thumb') {
    const h = hue(r.title || 'x');
    const bg = `background:linear-gradient(135deg,hsl(${h} 70% 58%),hsl(${(h + 40) % 360} 75% 45%))`;
    const letter = esc((r.title || '?').trim().charAt(0).toUpperCase());
    const img = r.image ? `<img src="${esc(r.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : '';
    const badge = cls === 'thumb' && r.source && r.source !== 'manual' ? `<span class="badge">${esc(C.SOURCE_LABEL[r.source] || r.source)}</span>` : '';
    return `<div class="${cls}" style="${bg}">${letter}${img}${badge}</div>`;
  }
  const STAPLE_RE = /^(?:(?:kosher |sea |table |flaky )?salt|(?:freshly )?(?:ground )?(?:black )?pepper|salt (?:and|&) (?:black )?pepper|(?:warm |cold |hot |boiling )?water|ice(?: cubes)?|cooking spray|nonstick (?:cooking )?spray)$/i;
  const isStaple = (ing) => STAPLE_RE.test(String(ing.name).trim());

  /* ================= Navigation ================= */
  function go(view) {
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.go === view));
    window.scrollTo({ top: 0 });
    if (view === 'chef') setTimeout(() => { const l = $('#chefLog'); window.scrollTo({ top: document.body.scrollHeight }); }, 30);
    if (view === 'import') setTimeout(() => { if (!$('#urlInput').value) $('#urlInput').focus({ preventScroll: true }); }, 50);
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-go]'); if (b) go(b.dataset.go); });

  /* ================= Recipes view ================= */
  function renderRecipes() {
    const q = state.query.toLowerCase();
    const sources = [...new Set(state.recipes.map((r) => r.source || 'manual'))];
    const hasFamily = state.recipes.some((r) => r.familyId);
    const chips = [...(hasFamily ? ['family'] : []), ...(sources.length > 1 ? sources : [])];
    if (!chips.includes(state.filter)) state.filter = 'all';
    $('#filterChips').innerHTML = chips.length ? ['all', ...chips].map((s) => `<button class="chip ${state.filter === s ? 'on' : ''}" data-f="${s}">${s === 'all' ? 'All' : s === 'family' ? '👨‍👩‍👧 Family' : esc(C.SOURCE_LABEL[s] || s)}</button>`).join('') : '';
    const list = state.recipes.filter((r) => (state.filter === 'all' || (state.filter === 'family' ? !!r.familyId : (r.source || 'manual') === state.filter)) &&
      (!q || r.title.toLowerCase().includes(q) || (r.ingredients || []).some((i) => i.name.toLowerCase().includes(q))));
    $('#recipeGrid').innerHTML = list.map((r) => `
      <button class="rcard" data-id="${r.id}">${thumbHTML(r)}
        <div class="meta"><div class="t">${esc(r.title)}</div>
        <div class="s">${Account && Account.ownerName(r) ? `From ${esc(Account.ownerName(r))}` : `${(r.ingredients || []).length} ingredients${r.totalTime ? ' · ' + fmtTime(r.totalTime) : ''}`}${r.familyId ? ' · 👨‍👩‍👧' : ''}</div></div>
      </button>`).join('');
    $('#recipesEmpty').hidden = state.recipes.length > 0;
  }
  function fmtTime(m) { return m >= 60 ? `${Math.floor(m / 60)} hr${m % 60 ? ' ' + (m % 60) + ' min' : ''}` : `${m} min`; }
  $('#filterChips').addEventListener('click', (e) => { const c = e.target.closest('[data-f]'); if (c) { state.filter = c.dataset.f; renderRecipes(); } });
  $('#search').addEventListener('input', (e) => { state.query = e.target.value; renderRecipes(); });
  $('#recipeGrid').addEventListener('click', (e) => { const c = e.target.closest('.rcard'); if (c) openRecipe(c.dataset.id); });

  /* ================= Sheet ================= */
  function openSheet(title, body, foot = '', actions = '') {
    $('#sheetTitle').textContent = title; $('#sheetBody').innerHTML = body; $('#sheetFoot').innerHTML = foot; $('#sheetActions').innerHTML = actions;
    $('#sheet').hidden = false; $('#sheetBody').scrollTop = 0; document.body.style.overflow = 'hidden';
  }
  function closeSheet() { $('#sheet').hidden = true; document.body.style.overflow = ''; }
  $('#sheetClose').onclick = closeSheet;
  $('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') closeSheet(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet(); });

  /* ================= Recipe detail ================= */
  function openRecipe(id) {
    const r = state.recipes.find((x) => x.id === id);
    if (!r) return;
    let scale = 1;
    const base = r.servings || null;
    const render = () => {
      const label = base ? `${Math.round(base * scale * 10) / 10} servings` : `×${scale}`;
      const ings = (r.ingredients || []).map((ing, i) => `
        <li><input type="checkbox" class="check" data-i="${i}" ${isStaple(ing) && state.settings.skipStaples ? '' : 'checked'}>
        <span>${esc(C.ingredientText(ing, scale))}</span><span class="cat">${esc(C.CAT_LABEL[C.categorize(ing.name)])}</span></li>`).join('');
      const steps = (r.steps || []).map((s) => s.startsWith('## ') ? `<li class="sec">${esc(s.slice(3))}</li>` : `<li><span>${esc(s)}</span></li>`).join('');
      const src = r.sourceUrl ? `<a href="${esc(r.sourceUrl)}" target="_blank" rel="noopener">View on ${esc(C.SOURCE_LABEL[r.source] || 'source')} ↗</a>` : '';
      openSheet(r.title, `
        ${thumbHTML(r, 'hero')}
        <h2 class="rtitle">${esc(r.title)}</h2>
        <div class="rinfo">${src}${r.totalTime ? `<span class="pill">⏱ ${fmtTime(r.totalTime)}</span>` : ''}${r.author ? `<span class="pill">by ${esc(r.author)}</span>` : ''}${Account && Account.ownerName(r) ? `<span class="pill">👨‍👩‍👧 Shared by ${esc(Account.ownerName(r))}</span>` : ''}</div>
        ${Account && Account.signedIn() && Account.isMine(r) && Account.family ? `<label class="toggle share-toggle"><span><b>Share with ${esc(Account.family.name)}</b><small>${r.familyId ? 'Your family can see and cook this.' : 'Only you can see this recipe.'}</small></span><input type="checkbox" id="shareR" ${r.familyId ? 'checked' : ''}><i></i></label>` : ''}
        <div class="section-h"><h3>Ingredients</h3>
          <div class="stepper"><button data-s="-">−</button><span>${label}</span><button data-s="+">+</button></div></div>
        ${ings ? `<ul class="ing-list">${ings}</ul>` : '<p class="hint">No ingredients saved. Tap Edit to add some.</p>'}
        ${steps ? `<div class="section-h"><h3>Steps</h3></div><ol class="steps">${steps}</ol>` : ''}
        ${r.notes ? `<div class="section-h"><h3>Notes</h3></div><p style="line-height:1.55;white-space:pre-wrap">${esc(r.notes)}</p>` : ''}`,
        (r.ingredients || []).length ? `<button class="btn primary wide" id="addSel">Add to grocery list</button>` : '',
        `<div class="row"><button class="btn small ghost" id="planR">🗓️ Plan</button>${!Account || Account.isMine(r) ? '<button class="btn small ghost" id="editR">Edit</button>' : '<button class="btn small ghost" id="copyR">Save a copy</button>'}</div>`);
      if ($('#shareR')) $('#shareR').addEventListener('change', (e) => { e.stopPropagation(); Account.setShared(r, e.target.checked); render(); });
      if ($('#copyR')) $('#copyR').onclick = () => {
        const { owner, familyId, updated, ...rest } = JSON.parse(JSON.stringify(r));
        const copy = { ...rest, id: C.uid(), created: Date.now(), author: rest.author || Account.ownerName(r) };
        saveRecipe(copy); closeSheet(); toast('Saved a copy to your recipes'); openRecipe(copy.id);
      };
      const upd = () => { const n = $$('#sheetBody .ing-list .check:checked').length; const b = $('#addSel'); if (b) { b.textContent = `Add ${n} item${n === 1 ? '' : 's'} to grocery list`; b.disabled = !n; } };
      upd();
      $('#sheetBody').onchange = upd;
      $$('[data-s]').forEach((b) => (b.onclick = () => { const steps = [0.5, 1, 1.5, 2, 3, 4]; let i = steps.indexOf(scale); i = Math.max(0, Math.min(steps.length - 1, i + (b.dataset.s === '+' ? 1 : -1))); scale = steps[i]; const y = $('#sheetBody').scrollTop; render(); $('#sheetBody').scrollTop = y; }));
      const add = $('#addSel');
      if (add) add.onclick = () => {
        const chosen = $$('#sheetBody .ing-list .check:checked').map((c) => r.ingredients[+c.dataset.i]);
        const { list, added } = C.mergeIntoGrocery(state.grocery, chosen, { recipeId: r.id, scale });
        state.grocery = list; saveGrocery(); closeSheet();
        toast(`Added ${chosen.length} item${chosen.length === 1 ? '' : 's'} to your list${added < chosen.length ? ` (${chosen.length - added} combined)` : ''}`);
      };
      if ($('#editR')) $('#editR').onclick = () => openEditor(JSON.parse(JSON.stringify(r)), { isNew: false });
      $('#planR').onclick = () => openDayPicker(r);
    };
    render();
  }

  /* ================= Editor (import preview + edit) ================= */
  function openEditor(draft, opts = {}) {
    const isNew = !!opts.isNew;
    draft.ingredients = draft.ingredients || [];
    const rows = () => draft.ingredients.map((ing, i) => `
      <div class="ed-ing">${isNew ? `<input type="checkbox" class="check" data-k="${i}" ${ing._skip ? '' : 'checked'} title="Add to grocery list">` : ''}
        <input type="text" class="input" data-i="${i}" value="${esc(ing.raw || C.ingredientText(ing))}">
        <button class="x" data-del="${i}" aria-label="Remove">✕</button></div>`).join('');
    if (isNew) draft.ingredients.forEach((ing) => { if (ing._skip == null) ing._skip = state.settings.skipStaples && isStaple(ing); });

    const helpBox = opts.needsHelp ? `
      <div class="notice">Couldn’t find the ingredients in that post. Creators often put them in the video itself, a pinned comment or a link in bio.
      Paste that text below${AI.caps().images ? ', or save the video and add it on the Import tab' : ''}.</div>
      <textarea class="input" id="helpText" rows="4" placeholder="Paste the caption, comment or recipe text">${esc(opts.caption || '')}</textarea>
      <button class="btn small" id="helpParse" style="margin-top:8px">Pull out ingredients</button>` : '';
    const vidSrc = ['tiktok', 'instagram', 'youtube', 'facebook', 'x'].includes(draft.source) && draft.sourceUrl;
    const canWatch = !!AI.caps().video && (draft._video ? !(draft._video.youtube && AI.caps().video !== 'native') : (vidSrc && Platform.canFetch && (draft.source !== 'youtube' || AI.caps().video === 'native')));
    const watchBtn = canWatch ? `<button class="btn small" id="edWatch" style="margin:4px 0 8px">🎬 ${draft._watched ? 'Watch the video again' : 'Watch the video for the recipe'}</button>` : '';
    const ok = isNew && draft.ingredients.length ? `<div class="notice ok">Found ${draft.ingredients.length} ingredient${draft.ingredients.length === 1 ? '' : 's'}${draft.steps && draft.steps.length ? ` and ${draft.steps.length} steps` : ''}. Untick anything you already have.</div>` : '';

    openSheet(isNew ? 'New recipe' : 'Edit recipe', `
      ${draft.image ? thumbHTML(draft, 'hero') : '<div style="height:12px"></div>'}
      ${ok}${helpBox}${watchBtn}${draft._watched ? '<div class="notice ok">Recipe taken from the video. Double-check the amounts.</div>' : ''}
      <div class="ed-field"><label>Title</label><input class="input" id="edTitle" value="${esc(draft.title || '')}"></div>
      <div class="ed-field"><label>Servings</label><input class="input" id="edServ" inputmode="numeric" value="${esc(draft.servings || '')}" style="max-width:120px"></div>
      <div class="ed-field"><label>Good for <span class="muted">(Randomize picks from these)</span></label><div class="meal-tags" id="edMeals">${MEALS.map((m) => `<button type="button" class="chip ${(draft.meals || []).includes(m) ? 'on' : ''}" data-m="${m}">${MEAL_LABEL[m]}</button>`).join('')}</div></div>
      <div class="ed-field"><label>Ingredients</label><div id="edIngs">${rows()}</div>
        <button class="link" id="edAddIng">+ Add ingredient</button></div>
      <div class="ed-field"><label>Steps <span class="muted">(one per line)</span></label><textarea class="input" id="edSteps" rows="6">${esc((draft.steps || []).join('\n'))}</textarea></div>
      <div class="ed-field"><label>Notes</label><textarea class="input" id="edNotes" rows="3">${esc(draft.notes || '')}</textarea></div>
      <div class="ed-field"><label>Source link</label><input class="input" id="edSrc" value="${esc(draft.sourceUrl || '')}" placeholder="https://"></div>
      ${Account && Account.signedIn() && Account.family ? `<label class="toggle"><span><b>Share with ${esc(Account.family.name)}</b><small>Family members can see and cook it.</small></span><input type="checkbox" id="edShare" ${draft.familyId ? 'checked' : ''}><i></i></label>` : ''}
      ${!isNew ? '<button class="btn ghost wide" id="edDelete" style="color:#C0392B;margin-top:8px">Delete recipe</button>' : ''}`,
      `<button class="btn primary wide" id="edSave"></button>`);

    const syncFromInputs = () => {
      $$('#edIngs input[type=text]').forEach((inp) => {
        const i = +inp.dataset.i; const prev = draft.ingredients[i];
        if (inp.value.trim() !== (prev.raw || C.ingredientText(prev))) { const p = C.parseIngredient(inp.value); p._skip = prev._skip; draft.ingredients[i] = p; }
      });
      $$('#edIngs .check').forEach((c) => { draft.ingredients[+c.dataset.k]._skip = !c.checked; });
    };
    const label = () => {
      const n = draft.ingredients.filter((x) => !x._skip && (x.raw || x.name)).length;
      $('#edSave').textContent = isNew && state.settings.autoAdd && n ? `Save & add ${n} to grocery list` : 'Save recipe';
    };
    const rerender = () => { $('#edIngs').innerHTML = rows(); label(); };
    label();
    $('#edIngs').addEventListener('change', () => { syncFromInputs(); label(); });
    $('#edIngs').addEventListener('click', (e) => { const d = e.target.closest('[data-del]'); if (d) { syncFromInputs(); draft.ingredients.splice(+d.dataset.del, 1); rerender(); } });
    $('#edAddIng').onclick = () => { syncFromInputs(); draft.ingredients.push({ raw: '', qty: null, unit: '', name: '', note: '', _skip: false }); rerender(); const all = $$('#edIngs input[type=text]'); all[all.length - 1].focus(); };
    if ($('#edWatch')) $('#edWatch').onclick = async () => {
      syncFromInputs();
      try {
        let video = draft._video;
        if (!video) { loading(true, 'Opening the post…'); const res = await C.importFromUrl(draft.sourceUrl, (u) => Platform.fetchText(u)); loading(false); video = res.video; draft._caption = res.caption; }
        if (!video) return toast('Couldn’t find the video in that post. Save it and use Import → Video.', 4000);
        const v = await watchVideo(video, draft._caption || '');
        if (!v.ingredients.length) return toast('No recipe found in the video', 3500);
        draft.ingredients = v.ingredients.map((x) => ({ ...x, _skip: isNew && state.settings.skipStaples && isStaple(x) }));
        if (v.steps.length) $('#edSteps').value = v.steps.join('\n');
        if (!$('#edServ').value && v.servings) $('#edServ').value = v.servings;
        draft._watched = true;
        rerender(); toast(`Found ${v.ingredients.length} ingredients in the video`);
      } catch (e) { loading(false); toast(aiErrorText(e), 4500); }
    };
    $('#edMeals').onclick = (e) => { const b = e.target.closest('[data-m]'); if (b) b.classList.toggle('on'); };
    if ($('#helpParse')) $('#helpParse').onclick = async () => {
      const t = $('#helpText').value.trim(); if (!t) return;
      const parsed = await parseText(t);
      if (!parsed.ingredients.length) { toast('Still no ingredients found in that text'); return; }
      syncFromInputs();
      draft.ingredients = parsed.ingredients.map((x) => ({ ...x, _skip: state.settings.skipStaples && isStaple(x) }));
      if (parsed.steps.length && !$('#edSteps').value.trim()) $('#edSteps').value = parsed.steps.join('\n');
      if (parsed.title && parsed.title !== 'Imported recipe' && (!draft.title || /^(TikTok|Instagram|Imported)/i.test(draft.title))) $('#edTitle').value = parsed.title;
      rerender(); toast(`Found ${parsed.ingredients.length} ingredients`);
    };
    if ($('#edDelete')) $('#edDelete').onclick = async () => { if (await ask(`Delete “${draft.title}”?`, 'Delete')) { deleteRecipe(draft.id); closeSheet(); toast('Recipe deleted'); } };
    $('#edSave').onclick = () => {
      syncFromInputs();
      const ingredients = draft.ingredients.filter((x) => (x.raw || x.name || '').trim());
      const forList = ingredients.filter((x) => !x._skip);
      const r = {
        id: draft.id || C.uid(), created: draft.created || Date.now(), updated: Date.now(),
        title: $('#edTitle').value.trim() || 'Untitled recipe',
        servings: parseInt($('#edServ').value, 10) || null,
        ingredients: ingredients.map(({ _skip, ...x }) => x),
        steps: $('#edSteps').value.split('\n').map((s) => s.trim()).filter(Boolean),
        notes: $('#edNotes').value.trim(),
        sourceUrl: $('#edSrc').value.trim(),
        meals: $$('#edMeals .chip.on').map((b) => b.dataset.m),
        source: draft.source || 'manual', image: draft.image || '', author: draft.author || '', totalTime: draft.totalTime || null,
        owner: draft.owner, familyId: $('#edShare') ? ($('#edShare').checked ? Account.family.id : null) : (draft.familyId || null),
      };
      saveRecipe(r);
      if (isNew && state.settings.autoAdd && forList.length) {
        const { list } = C.mergeIntoGrocery(state.grocery, forList.map(({ _skip, ...x }) => x), { recipeId: r.id });
        state.grocery = list; saveGrocery();
        toast(`Saved — ${forList.length} ingredient${forList.length === 1 ? '' : 's'} added to your list`);
      } else toast('Recipe saved');
      closeSheet();
      if (isNew) { go('recipes'); resetImport(); }
    };
  }

  /* ================= Import ================= */
  function resetImport() { $('#urlInput').value = ''; $('#textInput').value = ''; photos = []; renderPhotos(); }

  async function parseText(text) {
    if (AI.caps().ready && state.settings.useAI) {
      try { loading(true, 'Reading the recipe…'); const r = await aiExtract(text); if (r.ingredients.length) return r; }
      catch (e) { toast(aiErrorText(e) + ' Used the built-in parser.', 3500); }
      finally { loading(false); }
    }
    return C.parseRecipeText(text);
  }

  async function importUrl() {
    const raw = $('#urlInput').value.trim();
    const url = C.extractUrl(raw) || (/^[\w-]+\.[\w.-]+\//.test(raw) ? 'https://' + raw : '');
    if (!url) { toast('Paste a link that starts with https://'); return; }
    const source = C.detectSource(url);
    if (!Platform.canFetch) {
      // Browser sandboxes block reading other websites; guide the user to the caption path.
      $('#urlNote').hidden = false;
      $('#urlNote').innerHTML = `Link import runs in the installed app (Android, iPhone, Windows, Mac, Linux). In this web version, open the ${esc(C.SOURCE_LABEL[source])} post, copy the caption${AI.caps().images ? ', save the video or take a screenshot' : ''}, and paste it below — the link is saved with the recipe.`;
      pendingSource = { url, source };
      $('#textInput').focus();
      return;
    }
    loading(true, `Importing from ${C.SOURCE_LABEL[source]}…`);
    try {
      const res = await C.importFromUrl(url, (u) => Platform.fetchText(u));
      loading(false);
      let draft = { ...res.recipe, _video: res.video || null };
      const c = AI.caps();
      if (!res.structured && c.ready && state.settings.useAI) {
        // 1) read the caption with AI
        if (res.caption && res.caption.length > 20) {
          try {
            loading(true, 'Reading the caption…');
            const a = await aiExtract(res.caption);
            if (a.ingredients.length >= draft.ingredients.length) draft = { ...draft, ...a, title: a.title && a.title !== 'Imported recipe' ? a.title : draft.title };
          } catch (e) { /* keep the built-in parse */ } finally { loading(false); }
        }
        // 2) no recipe in the caption? watch the video
        if (draft.ingredients.length < 3 && res.video && AI.config.watchVideos && c.video && !(res.video.youtube && c.video !== 'native')) {
          try {
            const v = await watchVideo(res.video, res.caption);
            if (v.ingredients.length > draft.ingredients.length) draft = { ...draft, ...v, title: draft.title && !/^Imported/.test(draft.title) ? draft.title : v.title, _watched: true };
          } catch (e) { toast(aiErrorText(e), 4500); }
        }
      }
      openEditor(draft, { isNew: true, needsHelp: !draft.ingredients.length, caption: res.caption });
    } catch (e) {
      loading(false);
      openEditor({ title: '', ingredients: [], steps: [], sourceUrl: url, source }, { isNew: true, needsHelp: true });
      toast(source === 'instagram' ? 'Instagram blocked that request — paste the caption instead' : 'Couldn’t reach that page — paste the recipe text instead', 4000);
    }
  }
  let pendingSource = null;

  async function importText() {
    const text = $('#textInput').value.trim();
    if (!text) { toast('Paste a caption or recipe first'); return; }
    const url = (pendingSource && pendingSource.url) || C.extractUrl(text);
    const r = await parseText(text);
    const draft = { ...r, sourceUrl: url || '', source: url ? C.detectSource(url) : 'text' };
    pendingSource = null; $('#urlNote').hidden = true;
    openEditor(draft, { isNew: true, needsHelp: !r.ingredients.length, caption: text });
  }

  // media: one video or up to 6 images (AI)
  let photos = [];
  function renderPhotos() {
    $('#photoThumbs').innerHTML = photos.map((p) => p.kind === 'video' ? `<div class="vid" title="${esc(p.file.name)}">🎬</div>` : `<img src="${p.url}" alt="">`).join('');
    $('#importPhotoBtn').disabled = !photos.length;
    $('#importPhotoBtn').textContent = photos.some((p) => p.kind === 'video') ? 'Watch video for the recipe' : 'Read recipe from images';
  }
  function addPhotos(files) {
    const list = [...files];
    const vid = list.find((f) => f.type.startsWith('video/'));
    if (vid) photos = [{ file: vid, kind: 'video', url: '' }];
    else {
      photos = photos.filter((p) => p.kind !== 'video');
      list.filter((f) => f.type.startsWith('image/')).slice(0, 6 - photos.length).forEach((f) => photos.push({ file: f, kind: 'image', url: URL.createObjectURL(f) }));
    }
    renderPhotos();
  }
  async function shrink(file, max = 1600, quality = 0.85) {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); });
    const s = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas'); c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return { blob: await new Promise((r) => c.toBlob(r, 'image/jpeg', quality)), dataUrl: c.toDataURL('image/jpeg', 0.6) };
  }
  async function importPhotos() {
    if (!photos.length || !AI.caps().ready) return;
    const caption = $('#textInput').value.trim();
    const srcUrl = (pendingSource && pendingSource.url) || C.extractUrl(caption) || '';
    try {
      if (photos[0].kind === 'video') {
        const file = photos[0].file;
        let image = '';
        try { const { frames } = await AI.videoFrames(file, 1, 480); if (frames[0]) image = (await shrink(frames[0], 480, 0.6)).dataUrl; } catch (e) {}
        const r = await watchVideo({ blob: file }, caption);
        openEditor({ ...r, image, source: srcUrl ? C.detectSource(srcUrl) : 'photo', sourceUrl: srcUrl, _watched: true }, { isNew: true, needsHelp: !r.ingredients.length });
      } else {
        loading(true, 'Reading your screenshots…');
        const imgs = await Promise.all(photos.map((p) => shrink(p.file)));
        const thumb = await shrink(photos[0].file, 480, 0.6);
        const r = await aiExtract(caption, imgs.map((x) => x.blob));
        loading(false);
        openEditor({ ...r, image: thumb.dataUrl, source: srcUrl ? C.detectSource(srcUrl) : 'photo', sourceUrl: srcUrl }, { isNew: true, needsHelp: !r.ingredients.length });
      }
    } catch (e) {
      loading(false);
      toast(e && e.code === 'not_granted' ? 'Claude access wasn’t allowed' : aiErrorText(e), 4500);
    }
  }

  $('#importUrlBtn').onclick = importUrl;
  $('#urlInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') importUrl(); });
  $('#importTextBtn').onclick = importText;
  $('#importPhotoBtn').onclick = importPhotos;
  $('#photoInput').onchange = (e) => addPhotos(e.target.files);
  const dz = $('#dropZone');
  ['dragover', 'dragenter'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, () => dz.classList.remove('over')));
  dz.addEventListener('drop', (e) => { e.preventDefault(); addPhotos(e.dataTransfer.files); });
  document.addEventListener('paste', (e) => {
    if (!$('#view-import').classList.contains('active') || !AI.caps().images) return;
    const files = [...(e.clipboardData && e.clipboardData.files || [])]; if (files.length) { addPhotos(files); e.preventDefault(); }
  });
  $('#pasteBtn').onclick = async () => {
    try { const t = await navigator.clipboard.readText(); const u = C.extractUrl(t); $('#urlInput').value = u || t; if (u) importUrl(); }
    catch (e) { $('#urlInput').focus(); toast('Long-press the box and choose Paste'); }
  };
  $('#manualBtn').onclick = () => openEditor({ title: '', ingredients: [{ raw: '', qty: null, unit: '', name: '', note: '' }], steps: [], source: 'manual' }, { isNew: true });

  /* ================= Grocery ================= */
  const qtyText = (it) => it.qty != null ? C.ingredientText({ qty: it.qty, qtyMax: null, unit: it.unit, name: '', note: '' }).trim() : (it.unit || '');
  function renderGrocery() {
    const items = state.grocery;
    const left = items.filter((x) => !x.checked).length;
    $('#groceryCount').textContent = items.length ? `${left} to buy${items.length - left ? ` · ${items.length - left} done` : ''}` : '';
    const tc = $('#tabCount'); tc.hidden = !left; tc.textContent = left;
    $('#groceryEmpty').hidden = items.length > 0;
    $('.list-actions').style.visibility = items.length ? '' : 'hidden';
    const titles = Object.fromEntries(state.recipes.map((r) => [r.id, r.title]));
    const groups = {};
    for (const it of items) (groups[it.checked ? 'zdone' : it.category || 'other'] ||= []).push(it);
    const order = [...C.CAT_ORDER, 'zdone'];
    $('#groceryList').innerHTML = order.filter((c) => groups[c]).map((c) => `
      <div class="aisle"><h4>${c === 'zdone' ? 'In the cart' : C.CAT_LABEL[c]}</h4><ul>
      ${groups[c].map((it) => {
        const q = qtyText(it);
        const from = (it.from || []).map((id) => titles[id]).filter(Boolean);
        return `<li class="gitem ${it.checked ? 'done' : ''}"><input type="checkbox" class="check" data-g="${it.id}" ${it.checked ? 'checked' : ''}>
          <div class="txt">${q ? `<span class="qty">${esc(q)}</span> ` : ''}${esc(it.name)}${from.length ? `<span class="from">for ${esc(from.join(', '))}</span>` : ''}</div>
          <button class="x" data-gx="${it.id}" aria-label="Remove">✕</button></li>`;
      }).join('')}</ul></div>`).join('');
  }
  $('#groceryList').addEventListener('change', (e) => { const c = e.target.closest('[data-g]'); if (!c) return; const it = state.grocery.find((x) => x.id === c.dataset.g); if (it) { it.checked = c.checked; saveGrocery(); } });
  $('#groceryList').addEventListener('click', (e) => { const x = e.target.closest('[data-gx]'); if (x) { state.grocery = state.grocery.filter((i) => i.id !== x.dataset.gx); saveGrocery(); } });
  $('#addItemForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('#addItemInput').value.trim(); if (!v) return;
    const lines = v.split(/\n|;/).map((s) => s.trim()).filter(Boolean).map(C.parseIngredient);
    state.grocery = C.mergeIntoGrocery(state.grocery, lines, {}).list; saveGrocery();
    $('#addItemInput').value = '';
  });
  $('#clearCheckedBtn').onclick = () => { const n = state.grocery.filter((x) => x.checked).length; if (!n) return toast('Nothing checked off yet'); state.grocery = state.grocery.filter((x) => !x.checked); saveGrocery(); toast(`Cleared ${n} item${n === 1 ? '' : 's'}`); };
  $('#clearAllBtn').onclick = async () => { if (await ask('Clear the whole grocery list?', 'Clear all')) { state.grocery = []; saveGrocery(); } };
  $('#copyListBtn').onclick = () => {
    const groups = {};
    state.grocery.filter((x) => !x.checked).forEach((it) => (groups[it.category || 'other'] ||= []).push(it));
    const txt = C.CAT_ORDER.filter((c) => groups[c]).map((c) => `${C.CAT_LABEL[c]}\n` + groups[c].map((it) => `☐ ${[qtyText(it), it.name].filter(Boolean).join(' ')}`).join('\n')).join('\n\n');
    copyText(txt || 'List is empty', 'Grocery list copied');
  };


  /* ================= Meal plan ================= */
  const MEALS = ['breakfast', 'lunch', 'dinner'];
  const MEAL_LABEL = { breakfast: 'Breakfast', lunch: 'Lunch', dinner: 'Dinner' };
  const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const DAY_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function addDays(d, n) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; }
  function dateKey(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
  function weekStart(offset = 0) { const t = new Date(); const dow = (t.getDay() + 6) % 7; return addDays(t, -dow + offset * 7); } // Monday
  function weekDays(offset = state.weekOffset) { const s = weekStart(offset); return [...Array(7)].map((_, i) => addDays(s, i)); }
  const fmtDay = (d) => `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  const recipeById = (id) => state.recipes.find((r) => r.id === id);
  const planMeals = () => MEALS.filter((m) => (state.settings.planMeals || ['dinner']).includes(m));
  const slotOf = (key, meal) => { const s = state.plan[key] && state.plan[key][meal]; return s && recipeById(s.id) ? s : null; };
  function setSlot(key, meal, val) {
    if (val) (state.plan[key] ||= {})[meal] = val;
    else if (state.plan[key]) { delete state.plan[key][meal]; }
  }

  let rolled = new Set();
  function renderPlan() {
    if (!$('#planDays')) return;
    const days = weekDays();
    const todayKey = dateKey(new Date());
    const o = state.weekOffset;
    $('#weekLabel').textContent = o === 0 ? 'This week' : o === 1 ? 'Next week' : o === -1 ? 'Last week' : `${fmtDay(days[0])} week`;
    $('#weekSub').textContent = `${fmtDay(days[0])} – ${fmtDay(days[6])}`;
    const meals = planMeals();
    $('#mealChips').innerHTML = MEALS.map((m) => `<button class="chip ${meals.includes(m) ? 'on' : ''}" data-pm="${m}">${MEAL_LABEL[m]}</button>`).join('');
    const filled = days.reduce((n, d) => n + meals.filter((m) => slotOf(dateKey(d), m)).length, 0);
    $('#planToListBtn').disabled = !filled;
    $('#planDays').innerHTML = days.map((d) => {
      const key = dateKey(d);
      const slots = meals.map((m) => {
        const s = slotOf(key, m);
        const sid = `${key}|${m}`;
        if (!s) return `<div class="slot"><span class="slot-meal">${MEAL_LABEL[m]}</span><button class="slot-empty" data-add="${sid}">+ Add a recipe</button>
          <div class="slot-btns"><button data-roll="${sid}" title="Random recipe">🎲</button></div></div>`;
        const r = recipeById(s.id);
        return `<div class="slot ${rolled.has(sid) ? 'rolled' : ''}"><span class="slot-meal">${MEAL_LABEL[m]}</span>
          <button class="slot-recipe" data-open="${r.id}">${thumbHTML(r, 'thumb mini')}<span class="nm">${esc(r.title)}</span></button>
          <div class="slot-btns"><button data-roll="${sid}" title="Re-roll" ${s.locked ? 'disabled' : ''}>🎲</button><button data-lock="${sid}" class="${s.locked ? 'on' : ''}" title="${s.locked ? 'Unlock' : 'Lock — Randomize keeps it'}">${s.locked ? '🔒' : '🔓'}</button><button data-clear="${sid}" title="Remove">✕</button></div></div>`;
      }).join('');
      return `<div class="day ${key === todayKey ? 'today' : ''}"><div class="day-h"><b>${DAY_FULL[d.getDay()]}</b><small>${key === todayKey ? 'Today · ' : ''}${fmtDay(d)}</small></div>${slots}</div>`;
    }).join('');
    rolled = new Set();
  }

  // Pool of candidates for a meal: recipes tagged for that meal, else anything untagged, else everything
  function poolFor(meal) {
    const tagged = state.recipes.filter((r) => (r.meals || []).includes(meal));
    if (tagged.length) return tagged;
    const untagged = state.recipes.filter((r) => !(r.meals || []).length);
    return untagged.length ? untagged : state.recipes;
  }
  function shuffle(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  // Pick a recipe for a slot, avoiding anything already used this week (and the same thing on the day before/after)
  function pickRandom(meal, used, avoid = []) {
    const pool = poolFor(meal);
    if (!pool.length) return null;
    const fresh = shuffle(pool.filter((r) => !used.has(r.id) && !avoid.includes(r.id)));
    if (fresh.length) return fresh[0];
    const ok = shuffle(pool.filter((r) => !avoid.includes(r.id)));
    return (ok[0] || shuffle(pool)[0]);
  }
  function usedThisWeek(exceptSid) {
    const used = new Set();
    weekDays().forEach((d) => MEALS.forEach((m) => { const sid = `${dateKey(d)}|${m}`; const s = slotOf(dateKey(d), m); if (s && sid !== exceptSid) used.add(s.id); }));
    return used;
  }
  function neighbors(key, meal) {
    const d = new Date(key + 'T12:00:00');
    return [-1, 1].map((n) => slotOf(dateKey(addDays(d, n)), meal)).filter(Boolean).map((s) => s.id);
  }
  function rollSlot(sid) {
    const [key, meal] = sid.split('|');
    const cur = slotOf(key, meal);
    const used = usedThisWeek(sid);
    const r = pickRandom(meal, used, [...neighbors(key, meal), ...(cur ? [cur.id] : [])]);
    if (!r) return toast('Import a few recipes first, then Randomize');
    setSlot(key, meal, { id: r.id, locked: false });
    rolled.add(sid); savePlan();
  }
  function randomizeWeek() {
    if (!state.recipes.length) { toast('Import a few recipes first, then Randomize'); go('import'); return; }
    const meals = planMeals();
    const days = weekDays();
    // locked slots stay; everything else is cleared, then refilled
    days.forEach((d) => meals.forEach((m) => { const s = slotOf(dateKey(d), m); if (!s || !s.locked) setSlot(dateKey(d), m, null); }));
    const used = usedThisWeek();
    let n = 0;
    days.forEach((d) => meals.forEach((m) => {
      const key = dateKey(d);
      if (slotOf(key, m)) return;
      const r = pickRandom(m, used, neighbors(key, m));
      if (r) { setSlot(key, m, { id: r.id, locked: false }); used.add(r.id); rolled.add(`${key}|${m}`); n++; }
    }));
    savePlan();
    const uniq = new Set(state.recipes.map((r) => r.id)).size;
    toast(`Planned ${n} meal${n === 1 ? '' : 's'}${uniq < n ? ' — import more recipes for more variety' : ''} 🎲`);
  }

  function openRecipePicker(sid) {
    const [key, meal] = sid.split('|');
    const d = new Date(key + 'T12:00:00');
    const render = (q = '') => {
      const list = state.recipes.filter((r) => !q || r.title.toLowerCase().includes(q.toLowerCase()));
      $('#pickUl').innerHTML = list.map((r) => `<li><button data-pick="${r.id}">${thumbHTML(r, 'thumb mini')}<span>${esc(r.title)}</span></button></li>`).join('') ||
        '<p class="hint">No recipes yet — import some first.</p>';
    };
    openSheet(`${DAY_FULL[d.getDay()]} ${MEAL_LABEL[meal].toLowerCase()}`, `
      <div style="height:12px"></div>
      <button class="btn primary wide" id="pickRandom">🎲 Surprise me</button>
      <input class="search" id="pickSearch" type="search" placeholder="Search recipes" style="margin-top:12px">
      <ul class="pick-list" id="pickUl"></ul>`);
    render();
    $('#pickSearch').oninput = (e) => render(e.target.value);
    $('#pickRandom').onclick = () => { closeSheet(); rollSlot(sid); };
    $('#pickUl').onclick = (e) => { const b = e.target.closest('[data-pick]'); if (!b) return; setSlot(key, meal, { id: b.dataset.pick, locked: false }); rolled.add(sid); savePlan(); closeSheet(); };
  }

  function openDayPicker(r) {
    let meal = (r.meals || []).find((m) => planMeals().includes(m)) || (r.meals || [])[0] || planMeals()[planMeals().length - 1] || 'dinner';
    const days = [...Array(14)].map((_, i) => addDays(new Date(), i));
    const render = () => {
      $('#dpMeals').innerHTML = MEALS.map((m) => `<button class="chip ${m === meal ? 'on' : ''}" data-dm="${m}">${MEAL_LABEL[m]}</button>`).join('');
      $('#dpDays').innerHTML = days.map((d, i) => { const s = slotOf(dateKey(d), meal); return `<button data-dk="${dateKey(d)}">${i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : DAY_NAMES[d.getDay()]}<small>${s ? '↺ ' + esc(recipeById(s.id).title.slice(0, 14)) : fmtDay(d)}</small></button>`; }).join('');
    };
    openSheet(`Plan “${r.title}”`, `<div style="height:12px"></div><div class="meal-tags" id="dpMeals"></div><div class="day-pick" id="dpDays"></div>`);
    render();
    $('#dpMeals').onclick = (e) => { const b = e.target.closest('[data-dm]'); if (b) { meal = b.dataset.dm; render(); } };
    $('#dpDays').onclick = (e) => {
      const b = e.target.closest('[data-dk]'); if (!b) return;
      setSlot(b.dataset.dk, meal, { id: r.id, locked: true });
      if (!planMeals().includes(meal)) { state.settings.planMeals = [...planMeals(), meal]; saveSettings(); }
      savePlan(); closeSheet();
      const d = new Date(b.dataset.dk + 'T12:00:00');
      toast(`Planned for ${DAY_FULL[d.getDay()]} ${MEAL_LABEL[meal].toLowerCase()}`);
    };
  }

  $('#planDays').addEventListener('click', (e) => {
    const t = e.target.closest('button'); if (!t) return;
    const d = t.dataset;
    if (d.open) openRecipe(d.open);
    else if (d.add) openRecipePicker(d.add);
    else if (d.roll) rollSlot(d.roll);
    else if (d.lock) { const [k, m] = d.lock.split('|'); const s = slotOf(k, m); if (s) { s.locked = !s.locked; savePlan(); } }
    else if (d.clear) { const [k, m] = d.clear.split('|'); setSlot(k, m, null); savePlan(); }
  });
  $('#mealChips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pm]'); if (!b) return;
    let pm = planMeals();
    pm = pm.includes(b.dataset.pm) ? pm.filter((m) => m !== b.dataset.pm) : [...pm, b.dataset.pm];
    if (!pm.length) return toast('Plan at least one meal a day');
    state.settings.planMeals = MEALS.filter((m) => pm.includes(m)); saveSettings(); renderPlan();
  });
  $('#weekPrev').onclick = () => { state.weekOffset--; renderPlan(); };
  $('#weekNext').onclick = () => { state.weekOffset++; renderPlan(); };
  $('#randomizeBtn').onclick = randomizeWeek;
  $('#clearWeekBtn').onclick = async () => {
    if (!(await ask('Clear every meal planned for this week (locked ones too)?', 'Clear week'))) return;
    weekDays().forEach((d) => { delete state.plan[dateKey(d)]; }); savePlan();
  };
  $('#planToListBtn').onclick = () => {
    const counts = {};
    weekDays().forEach((d) => planMeals().forEach((m) => { const s = slotOf(dateKey(d), m); if (s) counts[s.id] = (counts[s.id] || 0) + 1; }));
    let total = 0;
    for (const [id, times] of Object.entries(counts)) {
      const r = recipeById(id);
      const ings = (r.ingredients || []).filter((i) => !(state.settings.skipStaples && isStaple(i)));
      state.grocery = C.mergeIntoGrocery(state.grocery, ings, { recipeId: id, scale: times }).list;
      total += ings.length;
    }
    saveGrocery();
    const n = Object.keys(counts).length;
    toast(`Added ingredients from ${n} recipe${n === 1 ? '' : 's'} to your list`);
  };

  /* ================= AI settings ================= */
  const AI_FIELDS = { geminiKey: '#aiGeminiKey', geminiModel: '#aiGeminiModel', openrouterKey: '#aiOpenrouterKey', openrouterModel: '#aiOpenrouterModel', ollamaUrl: '#aiOllamaUrl', ollamaModel: '#aiOllamaModel', customUrl: '#aiCustomUrl', customKey: '#aiCustomKey', customModel: '#aiCustomModel' };
  function showProviderFields() {
    const p = $('#aiProvider').value;
    $$('.aip').forEach((el) => { el.hidden = !el.dataset.p.split(' ').includes(p); });
  }
  async function renderAISettings() {
    const cfg = AI.config, c = AI.caps();
    const claudeOnly = !Platform.canCallApis;
    $('#aiConfig').hidden = claudeOnly;
    $('#setWatch').checked = cfg.watchVideos !== false;
    if (!claudeOnly && document.activeElement && !document.activeElement.closest('#aiConfig')) {
      $('#aiProvider').value = cfg.provider;
      for (const [k, sel] of Object.entries(AI_FIELDS)) $(sel).value = cfg[k] || '';
      showProviderFields();
    }
    let status;
    if (claudeOnly) status = c.ready ? 'Using Claude, built into this web version. It reads captions and screenshots and looks through uploaded videos frame by frame. The installed apps can use free Gemini or OpenRouter keys instead.' : 'AI isn’t available in this view.';
    else if (!c.ready) status = 'Not set up yet. Gemini is the best free option: it can watch videos. It takes about a minute to get a key.';
    else { let model = ''; try { model = await AI.currentModel(); } catch (e) {} status = `Using ${c.label}${model ? ` (${model})` : ''}. ${c.video === 'native' ? 'Can watch videos.' : c.video === 'frames' ? 'Watches videos frame by frame.' : 'Captions and chat only.'}`; }
    $('#aiStatus').textContent = status;
  }
  $('#aiProvider').addEventListener('change', showProviderFields);
  $('#setWatch').addEventListener('change', (e) => AI.setConfig({ watchVideos: e.target.checked }));
  $('#aiSave').onclick = async () => {
    const patch = { provider: $('#aiProvider').value };
    for (const [k, sel] of Object.entries(AI_FIELDS)) patch[k] = $(sel).value.trim();
    if (!patch.openrouterModel) patch.openrouterModel = 'openrouter/free';
    if (!patch.ollamaUrl) patch.ollamaUrl = 'http://localhost:11434';
    AI.setConfig(patch);
    document.activeElement && document.activeElement.blur();
    refreshAIUI();
    if (!AI.caps().ready) return toast('Add a key for the provider you picked', 3500);
    loading(true, 'Testing…');
    try { const t = await AI.generate({ prompt: 'Reply with just the word OK.' }); loading(false); toast(`AI works ✓ (${String(t).trim().slice(0, 20)})`); renderAISettings(); }
    catch (e) { loading(false); toast(aiErrorText(e), 5000); }
  };

  /* ================= Chef (AI assistant) ================= */
  const CHAT_KEY = 'saucebox.chat';
  let chat = [];
  try { chat = JSON.parse(localStorage.getItem(CHAT_KEY) || '[]'); } catch (e) { chat = []; }
  let chefBusy = false;
  const saveChat = () => { try { localStorage.setItem(CHAT_KEY, JSON.stringify(chat.slice(-40))); } catch (e) {} };
  const SUGGESTIONS = [
    'Plan 5 easy dinners for this week',
    'What can I make with what’s on my grocery list?',
    'A high-protein breakfast I can prep ahead',
    'Something new to do with chicken thighs',
    'Plan the week using only my saved recipes',
    'Cheap family dinners under $15',
  ];

  function chefSystem() {
    const days = weekDays();
    const lib = state.recipes.slice(0, 80).map((r) => `${r.id} | ${r.title} | ${(r.meals || []).join('/') || 'any meal'} | ${(r.ingredients || []).slice(0, 8).map((i) => i.name).join(', ')}`).join('\n') || '(none yet)';
    const planned = days.map((d) => { const k = dateKey(d); const parts = MEALS.map((m) => { const s = slotOf(k, m); return s ? `${m}: ${recipeById(s.id).title}` : ''; }).filter(Boolean); return parts.length ? `${DAY_FULL[d.getDay()]}: ${parts.join(', ')}` : ''; }).filter(Boolean).join('\n') || '(nothing planned)';
    const list = state.grocery.filter((g) => !g.checked).slice(0, 50).map((g) => g.name).join(', ') || '(empty)';
    return `You are Chef, the friendly cooking assistant inside the Saucebox recipe app. Today is ${DAY_FULL[new Date().getDay()]}, ${fmtDay(new Date())}. The meal-plan week shown in the app runs ${fmtDay(days[0])} (Monday) to ${fmtDay(days[6])} (Sunday). The user plans these meals: ${planMeals().join(', ')}.

The user's saved recipes (id | title | good for | main ingredients):
${lib}

Already planned this week:
${planned}

On their grocery list: ${list}

Reply with ONLY a JSON object (no markdown, no code fences):
{"message": "short, friendly reply in plain text",
 "recipes": [{"title": "", "servings": 4, "time_minutes": 30, "meals": ["dinner"], "ingredients": ["2 cups rice", "1 lb chicken thighs"], "steps": ["..."], "why": "one short line on why it fits"}],
 "saved": ["ids of the user's saved recipes you are recommending"],
 "plan": [{"day": "Monday", "meal": "dinner", "recipe": "saved:<id>" or "new:<index into recipes>"}]}
Rules: prefer the user's saved recipes when they fit and reference them by id in "saved" or "plan"; only write new recipes when needed or asked, with complete ingredient amounts and steps; include "plan" only when the user asks to plan meals, using day names Monday–Sunday; keep "message" to 1–3 sentences; use empty arrays for anything you don't need.`;
  }

  function chefHistory() {
    return chat.filter((m) => !m.error).slice(-10).map((m) => m.role === 'user'
      ? { role: 'user', content: m.text }
      : { role: 'assistant', content: m.text + ((m.recipes || []).length ? '\n(Suggested: ' + m.recipes.map((r) => r.title).join(', ') + ')' : '') });
  }

  function normalizeChef(out, raw) {
    if (!out) return { text: String(raw || '').slice(0, 2000) || 'Sorry, I didn’t get that.', recipes: [], saved: [], plan: [] };
    const recipes = (Array.isArray(out.recipes) ? out.recipes : []).slice(0, 6).map((r) => ({
      _id: C.uid(), title: String(r.title || 'Recipe').slice(0, 120), servings: Number(r.servings) || null, totalTime: Number(r.time_minutes) || null,
      meals: (r.meals || []).filter((m) => MEALS.includes(m)), why: String(r.why || ''),
      ingredients: (r.ingredients || []).map((x) => typeof x === 'string' ? x : [x.amount, x.unit, x.name].filter(Boolean).join(' ')).filter(Boolean),
      steps: (r.steps || []).map(String).filter(Boolean),
    }));
    const saved = (Array.isArray(out.saved) ? out.saved : []).map(String).filter((id) => recipeById(id));
    const plan = (Array.isArray(out.plan) ? out.plan : []).map((p) => ({ day: String(p.day || ''), meal: MEALS.includes(String(p.meal).toLowerCase()) ? String(p.meal).toLowerCase() : 'dinner', recipe: String(p.recipe || p.recipeId || p.title || '') })).filter((p) => p.day && p.recipe);
    return { text: String(out.message || out.reply || '').trim() || (recipes.length ? 'Here are some ideas:' : 'Done.'), recipes, saved, plan };
  }

  function resolvePlanRecipe(msg, ref) {
    let m;
    if ((m = ref.match(/^saved:(.+)$/)) && recipeById(m[1].trim())) return { id: m[1].trim() };
    if ((m = ref.match(/^new:(\d+)$/)) && msg.recipes[+m[1]]) return { rec: msg.recipes[+m[1]] };
    if (recipeById(ref)) return { id: ref };
    const t = ref.replace(/^(saved|new):/, '').toLowerCase();
    const s = state.recipes.find((r) => r.title.toLowerCase() === t); if (s) return { id: s.id };
    const n = msg.recipes.find((r) => r.title.toLowerCase() === t); if (n) return { rec: n };
    return null;
  }
  function aiRecipeToDraft(rec) {
    return { id: rec._id, title: rec.title, servings: rec.servings, totalTime: rec.totalTime, meals: rec.meals, ingredients: rec.ingredients.map(C.parseIngredient), steps: rec.steps, notes: rec.why ? 'Chef: ' + rec.why : '', source: 'ai', sourceUrl: '' };
  }
  function ensureSaved(rec) {
    if (!recipeById(rec._id)) { const d = aiRecipeToDraft(rec); saveRecipe({ ...d, created: Date.now(), updated: Date.now(), image: '', author: 'Chef' }); }
    return rec._id;
  }
  function dayIndex(name) {
    const n = name.toLowerCase();
    if (n.startsWith('today')) return (new Date().getDay() + 6) % 7;
    if (n.startsWith('tomorrow')) return (new Date().getDay() + 7) % 7;
    const i = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].findIndex((d) => n.startsWith(d));
    return i;
  }

  function botHTML(m, idx) {
    if (m.error) return `<div class="msg bot err"><div class="bubble"><p>${esc(m.text)}</p></div></div>`;
    const paras = esc(m.text).split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');
    const saved = (m.saved || []).filter((id) => recipeById(id)).map((id) => `<button class="chip" data-chef-open="${id}">📖 ${esc(recipeById(id).title)}</button>`).join('');
    const recs = (m.recipes || []).map((r, i) => `
      <div class="rec-card"><b>${esc(r.title)}</b>
        <div class="why">${esc(r.why || '')}${r.why ? ' · ' : ''}${r.ingredients.length} ingredients${r.totalTime ? ` · ${fmtTime(r.totalTime)}` : ''}</div>
        <div class="row"><button class="btn small primary" data-chef-view="${idx}:${i}">${recipeById(r._id) ? 'Saved ✓ · View' : 'View & save'}</button><button class="btn small ghost" data-chef-list="${idx}:${i}">+ Grocery list</button></div></div>`).join('');
    let plan = '';
    if ((m.plan || []).length) {
      const rows = m.plan.map((p) => { const r = resolvePlanRecipe(m, p.recipe); const title = r ? (r.id ? recipeById(r.id).title : r.rec.title) : p.recipe; return `<tr><td>${esc(p.day)}</td><td>${esc(MEAL_LABEL[p.meal])}</td><td>${esc(title)}</td></tr>`; }).join('');
      plan = `<div class="plan-box"><table>${rows}</table><div class="row"><button class="btn small primary" data-chef-apply="${idx}">${m.applied ? 'Added to plan ✓' : 'Add to meal plan'}</button><button class="btn small ghost" data-chef-apply-list="${idx}">Plan + grocery list</button></div></div>`;
    }
    return `<div class="msg bot"><div class="bubble">${paras}${saved ? `<div class="saved-chips">${saved}</div>` : ''}</div>${recs ? `<div class="rec-cards">${recs}</div>` : ''}${plan}</div>`;
  }

  function renderChef() {
    if (!$('#chefLog')) return;
    const c = AI.caps();
    $('#chefSetup').hidden = c.ready;
    $('#chefForm').hidden = !c.ready;
    $('#chefClear').hidden = !chat.length;
    $('#chefSub').textContent = c.ready ? `Recipe ideas and meal plans · ${c.label}` : '';
    if (!c.ready) { $('#chefLog').innerHTML = ''; return; }
    const log = chat.map((m, i) => m.role === 'user' ? `<div class="msg user">${esc(m.text)}</div>` : botHTML(m, i)).join('');
    const sugg = !chat.length ? `<div class="msg bot"><div class="bubble"><p>Hi! I can suggest recipes, use up what you have, or plan your week${state.recipes.length ? ` from your ${state.recipes.length} saved recipe${state.recipes.length === 1 ? '' : 's'}` : ''}. Try one:</p></div></div><div class="suggest">${SUGGESTIONS.map((t) => `<button data-sugg="${esc(t)}">${esc(t)}</button>`).join('')}</div>` : '';
    $('#chefLog').innerHTML = sugg + log + (chefBusy ? '<div class="msg bot"><div class="bubble typing">Chef is thinking…</div></div>' : '');
  }

  async function sendChef(text) {
    text = String(text || '').trim();
    if (!text || chefBusy) return;
    chat.push({ role: 'user', text }); chefBusy = true; saveChat(); renderChef();
    $('#chefInput').value = ''; autoGrow();
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
    try {
      const raw = await AI.generate({ system: chefSystem(), messages: chefHistory(), json: true });
      chat.push({ role: 'assistant', ...normalizeChef(window.SauceAI.parseJSON(raw), raw) });
    } catch (e) {
      chat.push({ role: 'assistant', error: true, text: aiErrorText(e) });
    }
    chefBusy = false; saveChat(); renderChef();
    setTimeout(() => { const msgs = $$('#chefLog .msg.bot'); const last = msgs[msgs.length - 1]; if (last) last.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 30);
  }

  function applyChefPlan(idx, alsoList) {
    const m = chat[idx]; if (!m || !m.plan) return;
    const days = weekDays();
    let n = 0; const usedIds = {};
    m.plan.forEach((p) => {
      const di = dayIndex(p.day); if (di < 0) return;
      const r = resolvePlanRecipe(m, p.recipe); if (!r) return;
      const id = r.id || ensureSaved(r.rec);
      setSlot(dateKey(days[di]), p.meal, { id, locked: false });
      usedIds[id] = (usedIds[id] || 0) + 1; n++;
      if (!planMeals().includes(p.meal)) state.settings.planMeals = MEALS.filter((x) => [...planMeals(), p.meal].includes(x));
    });
    saveSettings(); savePlan();
    if (alsoList) {
      for (const [id, times] of Object.entries(usedIds)) {
        const r = recipeById(id); if (!r) continue;
        state.grocery = C.mergeIntoGrocery(state.grocery, (r.ingredients || []).filter((i) => !(state.settings.skipStaples && isStaple(i))), { recipeId: id, scale: times }).list;
      }
      saveGrocery();
    }
    m.applied = true; saveChat(); renderChef();
    toast(`Planned ${n} meal${n === 1 ? '' : 's'}${alsoList ? ' and updated your list' : ''}`);
  }

  $('#chefLog').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const d = b.dataset;
    if (d.sugg) return sendChef(d.sugg);
    if (d.chefOpen) return openRecipe(d.chefOpen);
    if (d.chefView) { const [mi, ri] = d.chefView.split(':').map(Number); const rec = chat[mi].recipes[ri]; return recipeById(rec._id) ? openRecipe(rec._id) : openEditor(aiRecipeToDraft(rec), { isNew: true }); }
    if (d.chefList) { const [mi, ri] = d.chefList.split(':').map(Number); const rec = chat[mi].recipes[ri]; const ings = rec.ingredients.map(C.parseIngredient).filter((i) => !(state.settings.skipStaples && isStaple(i))); state.grocery = C.mergeIntoGrocery(state.grocery, ings, recipeById(rec._id) ? { recipeId: rec._id } : {}).list; saveGrocery(); return toast(`Added ${ings.length} items to your list`); }
    if (d.chefApply) return applyChefPlan(+d.chefApply, false);
    if (d.chefApplyList) return applyChefPlan(+d.chefApplyList, true);
  });
  $('#chefForm').addEventListener('submit', (e) => { e.preventDefault(); sendChef($('#chefInput').value); });
  $('#chefInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !/Android|iPhone|iPad/i.test(navigator.userAgent)) { e.preventDefault(); sendChef($('#chefInput').value); } });
  function autoGrow() { const t = $('#chefInput'); t.style.height = 'auto'; t.style.height = Math.min(120, t.scrollHeight) + 'px'; }
  $('#chefInput').addEventListener('input', autoGrow);
  $('#chefClear').onclick = () => { chat = []; saveChat(); renderChef(); };


  /* ================= Updates from GitHub Releases ================= */
  const REPO = 'MacAttack1/saucebox';
  const UPD_KEY = 'saucebox.update';
  const upd = (() => { try { return { auto: true, lastCheck: 0, skip: '', ...JSON.parse(localStorage.getItem(UPD_KEY) || '{}') }; } catch (e) { return { auto: true, lastCheck: 0, skip: '' }; } })();
  const saveUpd = () => { try { localStorage.setItem(UPD_KEY, JSON.stringify(upd)); } catch (e) {} };
  const canUpdate = isNative || isElectron; // the web version is always the latest
  let desktopAuto = null; // null = unknown, true = electron-updater handles it, false = notify only

  function cmpVer(a, b) {
    const pa = String(a).replace(/^[vV]/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
    const pb = String(b).replace(/^[vV]/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1; }
    return 0;
  }
  function pickAsset(assets) {
    const find = (re) => (assets || []).find((a) => re.test(a.name));
    if (Platform.kind === 'android') return find(/\.apk$/i);
    if (Platform.kind === 'ios') return find(/\.ipa$/i);
    if (isElectron) {
      const p = window.sauceboxNative.platform, arch = window.sauceboxNative.arch;
      if (p === 'win32') return find(/Setup.*\.exe$/i) || find(/\.exe$/i);
      if (p === 'darwin') return find(new RegExp(`${arch}\\.dmg$`, 'i')) || find(/\.dmg$/i);
      if (p === 'linux') return find(/\.AppImage$/i) || find(/\.deb$/i);
    }
    return null;
  }
  function openExternal(url) {
    if (isElectron) return window.sauceboxNative.openExternal(url);
    const B = cap && cap.Plugins && cap.Plugins.Browser;
    if (B) return B.open({ url }).catch(() => window.open(url, '_system'));
    window.open(url, '_blank');
  }
  function releaseNotes(body) {
    return String(body || '').replace(/<!--[\s\S]*?-->/g, '').replace(/\*\*Full Changelog\*\*.*$/s, '').replace(/^#+\s*/gm, '').replace(/\*\*/g, '').trim().slice(0, 1500);
  }

  function showUpdateSheet(rel, opts = {}) {
    const version = String(rel.tag_name || '').replace(/^[vV]/, '');
    const asset = pickAsset(rel.assets);
    const notes = releaseNotes(rel.body);
    const howTo = Platform.kind === 'android'
      ? 'Tap Download, then open the file and tap Install. Your recipes stay on the phone.'
      : Platform.kind === 'ios' ? 'Download the new .ipa and install it with Sideloadly or AltStore like before.'
      : 'Download and run the installer. It replaces the old version.';
    openSheet('Update available', `
      <div style="height:14px"></div>
      <h2 class="rtitle">Saucebox ${esc(version)} is out</h2>
      <p class="hint">You have ${esc(VERSION)}. ${esc(howTo)}</p>
      ${notes ? `<div class="section-h"><h3>What’s new</h3></div><p style="white-space:pre-wrap;line-height:1.5">${esc(notes)}</p>` : ''}
      <button class="link" id="updSkip" style="margin-top:12px">Skip this version</button>`,
      `<button class="btn primary wide" id="updGo">${asset ? `Download ${esc(asset.name.replace(/^.*\.(\w+)$/, '.$1'))}` : 'Open the release page'}</button>`);
    $('#updGo').onclick = () => { openExternal(asset ? asset.browser_download_url : rel.html_url); closeSheet(); };
    $('#updSkip').onclick = () => { upd.skip = version; saveUpd(); closeSheet(); toast(`Won’t remind you about ${version}`); };
  }

  async function checkForUpdates(manual = false) {
    if (!canUpdate) return;
    upd.lastCheck = Date.now(); saveUpd();
    // Windows installer / Linux AppImage: download in the background and install on restart
    if (isElectron && window.sauceboxNative.updater && desktopAuto !== false) {
      const r = await window.sauceboxNative.updater.check().catch(() => ({ supported: false }));
      desktopAuto = !!r.supported;
      if (desktopAuto) { if (manual) toast(r.error ? 'Couldn’t check: ' + r.error : (r.version && cmpVer(r.version, VERSION) > 0 ? `Downloading ${r.version}…` : 'You’re up to date')); return; }
    }
    try {
      const res = await Platform.request({ url: `https://api.github.com/repos/${REPO}/releases/latest`, headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Saucebox' } });
      if (res.status === 404) { if (manual) toast('No releases published yet'); return; }
      if (res.status >= 400) throw new Error('GitHub said ' + res.status);
      const rel = JSON.parse(res.text);
      const latest = String(rel.tag_name || '').replace(/^[vV]/, '');
      if (cmpVer(latest, VERSION) > 0 && (manual || upd.skip !== latest)) showUpdateSheet(rel);
      else if (manual) toast(`You’re up to date (${VERSION})`);
    } catch (e) { if (manual) toast('Couldn’t check for updates. Are you online?'); }
  }

  if (isElectron && window.sauceboxNative.updater) {
    window.sauceboxNative.updater.onEvent((ev) => {
      const bar = $('#updateBar');
      if (ev.type === 'progress') { bar.hidden = false; bar.innerHTML = `<span>⬇️ Downloading update… ${ev.percent}%</span>`; }
      if (ev.type === 'downloaded') {
        bar.hidden = false;
        bar.innerHTML = `<span>✨ Saucebox ${esc(ev.version)} is ready</span><button class="btn small primary" id="updRestart">Restart now</button>`;
        $('#updRestart').onclick = () => window.sauceboxNative.updater.install();
      }
      if (ev.type === 'error') { bar.hidden = true; desktopAuto = false; }
    });
  }

  function renderUpdateSettings() {
    $('#updCard').hidden = !canUpdate;
    $('#setAutoUpdate').checked = upd.auto;
    $('#updInfo').textContent = `Version ${VERSION}${upd.lastCheck ? ` · last checked ${new Date(upd.lastCheck).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : ''}`;
  }
  $('#setAutoUpdate').addEventListener('change', (e) => { upd.auto = e.target.checked; saveUpd(); });
  $('#checkUpdBtn').onclick = async () => { $('#checkUpdBtn').disabled = true; await checkForUpdates(true); $('#checkUpdBtn').disabled = false; renderUpdateSettings(); };
  // check shortly after launch (at most every 6 hours), and when the app comes back to the foreground
  function maybeAutoCheck() { if (canUpdate && upd.auto && Date.now() - upd.lastCheck > 6 * 3600e3) checkForUpdates(false).then(renderUpdateSettings); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) maybeAutoCheck(); });

  /* ================= Accounts, families, Plus ================= */
  function renderAll() { renderRecipes(); renderGrocery(); renderPlan(); renderSettings(); renderChef(); }
  function showAuthGate() {
    const gate = !!(Account && Account.needsAuthScreen());
    document.body.classList.toggle('auth-mode', gate);
    if (gate) { $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-auth')); Account.renderAuth(); closeSheet(); }
    else if ($('#view-auth').classList.contains('active')) go('recipes');
    const btn = $('#acctBtn');
    if (Account && Account.enabled) {
      btn.hidden = false;
      const n = Account.signedIn() ? (Account.displayName() || Account.email || '?') : '';
      btn.textContent = n ? n.charAt(0).toUpperCase() : '👤';
      btn.classList.toggle('signed', !!n);
      btn.title = n ? 'Account & family' : 'Sign in';
    } else btn.hidden = true;
  }
  function initAccounts() {
    if (!window.SauceAccount) return;
    const acct = window.SauceAccount.create({
      $, $$, esc, toast, loading, ask, openSheet, closeSheet, Platform, cap, state,
      onAuthChange: (soft) => { showAuthGate(); if (!soft) renderAll(); else { renderRecipes(); } },
      clearLocalData: () => { state.recipes = []; state.grocery = []; state.plan = {}; lsSet(); renderAll(); },
      setSyncStatus: (t) => setSync(t),
      applyRemote: (patch) => {
        if (patch.recipes) state.recipes = patch.recipes;
        if (patch.grocery) state.grocery = patch.grocery;
        if (patch.plan) state.plan = patch.plan;
        if (patch.settings) state.settings = { ...DEFAULT_SETTINGS, ...patch.settings };
        lsSet(); renderAll();
      },
      saveRecipe, lsSet, renderAll, openExternal,
      newId: () => C.uid(),
      renameRecipe: (oldId, newId) => {
        Object.values(state.plan).forEach((day) => Object.values(day).forEach((slot) => { if (slot && slot.id === oldId) slot.id = newId; }));
        state.grocery.forEach((g) => { if (g.from) g.from = g.from.map((x) => (x === oldId ? newId : x)); });
        lsSet();
      },
    });
    if (!acct.enabled) return;
    Account = acct;
    $('#acctBtn').onclick = () => Account.openAccount();
    showAuthGate();
    Account.start().then(showAuthGate);
  }


  /* ================= Settings ================= */
  function renderSettings() {
    $('#setAutoAdd').checked = state.settings.autoAdd; $('#setSkipStaples').checked = state.settings.skipStaples; $('#setUseAI').checked = state.settings.useAI;
  }
  [['#setAutoAdd', 'autoAdd'], ['#setSkipStaples', 'skipStaples'], ['#setUseAI', 'useAI']].forEach(([sel, k]) => $(sel).addEventListener('change', (e) => { state.settings[k] = e.target.checked; saveSettings(); }));
  $('#copyBackupBtn').onclick = () => copyText(JSON.stringify({ app: 'saucebox', v: 1, recipes: state.recipes, grocery: state.grocery, plan: state.plan }), 'Backup copied — paste it somewhere safe');
  $('#restoreBtn').onclick = () => { $('#restoreInput').hidden = false; $('#restoreGo').hidden = false; $('#restoreInput').focus(); };
  $('#restoreGo').onclick = async () => {
    let data; try { data = JSON.parse($('#restoreInput').value); } catch (e) { return toast('That doesn’t look like a Saucebox backup'); }
    if (!data || !Array.isArray(data.recipes)) return toast('That doesn’t look like a Saucebox backup');
    if (!(await ask(`Add ${data.recipes.length} recipes and ${(data.grocery || []).length} list items from the backup?`, 'Restore'))) return;
    const have = new Set(state.recipes.map((r) => r.id));
    data.recipes.filter((r) => r && r.id && !have.has(r.id)).forEach((r) => { const { owner, familyId, ...rest } = r; saveRecipe(rest); });
    const gHave = new Set(state.grocery.map((g) => g.id));
    state.grocery = [...state.grocery, ...(data.grocery || []).filter((g) => g && !gHave.has(g.id))]; saveGrocery();
    if (data.plan && typeof data.plan === 'object') { for (const [k, v] of Object.entries(data.plan)) if (!state.plan[k]) state.plan[k] = v; savePlan(); }
    $('#restoreInput').value = ''; $('#restoreInput').hidden = true; $('#restoreGo').hidden = true; toast('Backup restored');
  };

  /* ================= Share-to-app (Android share sheet) ================= */
  let lastShare = { t: '', at: 0 };
  async function checkShareIntent() {
    const SI = cap && cap.Plugins && cap.Plugins.SendIntent;
    if (!SI) return;
    try {
      const r = await SI.checkSendIntentReceived();
      if (!r) return;
      const txt = [r.url, r.description, r.title].filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch (e) { return s; } }).join('\n');
      if (!txt || (txt === lastShare.t && Date.now() - lastShare.at < 5000)) return;
      lastShare = { t: txt, at: Date.now() };
      const url = C.extractUrl(txt);
      go('import');
      if (url) { $('#urlInput').value = url; importUrl(); } else { $('#textInput').value = txt; importText(); }
    } catch (e) { /* no intent */ }
  }
  window.addEventListener('sendIntentReceived', checkShareIntent);
  if (isElectron && window.sauceboxNative.onOpenUrl) window.sauceboxNative.onOpenUrl((u) => { go('import'); $('#urlInput').value = u; importUrl(); });


  /* ================= Deep links: saucebox://import?url=…  (iOS share sheet) ================= */
  function handleDeepLink(link) {
    if (!link || !/^saucebox:/i.test(link)) return;
    let u; try { u = new URL(link.replace(/^saucebox:\/\//i, 'https://saucebox.app/')); } catch (e) { return; }
    const url = u.searchParams.get('url'); const text = u.searchParams.get('text');
    const key = (url || '') + (text || '');
    if (!key || (key === lastShare.t && Date.now() - lastShare.at < 5000)) return;
    lastShare = { t: key, at: Date.now() };
    go('import');
    const found = C.extractUrl(url || text || '');
    if (found) { $('#urlInput').value = found; importUrl(); } else if (text) { $('#textInput').value = text; importText(); }
  }
  const AppPlugin = cap && cap.Plugins && cap.Plugins.App;
  if (isNative && AppPlugin) {
    try { AppPlugin.addListener('appUrlOpen', (ev) => handleDeepLink(ev && ev.url)); } catch (e) {}
    try { AppPlugin.getLaunchUrl().then((r) => r && handleDeepLink(r.url)).catch(() => {}); } catch (e) {}
  }

  /* ================= Boot ================= */
  const saved = lsGet();
  if (saved) { state.recipes = saved.recipes || []; state.grocery = saved.grocery || []; state.plan = saved.plan || {}; state.settings = { ...DEFAULT_SETTINGS, ...(saved.settings || {}) }; }
  $('#aiToggleRow').hidden = true;
  $('#versionTxt').textContent = 'v' + VERSION;
  $('#platformTxt').textContent = Platform.canFetch
    ? `Running as the ${Platform.kind === 'desktop' ? 'desktop' : Platform.kind === 'ios' ? 'iPhone' : 'Android'} app — link import is on.`
    : 'Web version — paste captions or screenshots. Install the app for one-tap link import and share-to-app.';
  renderRecipes(); renderGrocery(); renderSettings(); renderPlan();
  refreshAIUI(); renderUpdateSettings();
  initAccounts();
  initCloud(); initAI(); checkShareIntent();
  setTimeout(maybeAutoCheck, 3000);
})();
