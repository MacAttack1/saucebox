/* Saucebox app shell: storage, platform bridges, UI. */
(function () {
  'use strict';
  const C = window.Core;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const VERSION = '1.1.0';

  /* ================= Platform ================= */
  const cap = window.Capacitor;
  const isNative = !!(cap && cap.isNativePlatform && cap.isNativePlatform());
  const isElectron = !!(window.sauceboxNative && window.sauceboxNative.isElectron);
  const Platform = {
    kind: isElectron ? 'desktop' : isNative ? cap.getPlatform() : 'web',
    canFetch: isElectron || isNative,
    async fetchText(url) {
      if (isElectron) return window.sauceboxNative.fetchText(url);
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html,application/json;q=0.9,*/*;q=0.8' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    },
  };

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
    const i = state.recipes.findIndex((x) => x.id === r.id);
    if (i >= 0) state.recipes[i] = r; else state.recipes.unshift(r);
    lsSet(); renderRecipes(); renderPlan(); cloudSaveRecipe(r);
  }
  function deleteRecipe(id) {
    state.recipes = state.recipes.filter((r) => r.id !== id);
    let touched = false;
    Object.values(state.plan).forEach((day) => Object.keys(day).forEach((m) => { if (day[m] && day[m].id === id) { delete day[m]; touched = true; } }));
    if (touched) savePlan();
    lsSet(); renderRecipes();
    if (cloud.recipesCol) cloud.recipesCol.doc(id).delete().catch(() => {});
  }

  let gTimer = null;
  function saveGrocery() {
    lsSet(); renderGrocery();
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
    if (cloud.settingsDoc) try { await cloud.settingsDoc.set({ ...state.settings }); } catch (e) {}
  }

  /* ================= AI (Claude, only inside the Claude-hosted web version) ================= */
  const ai = { sample: null, images: false };
  async function initAI() {
    if (!window.claude || !window.claude.use) return;
    try {
      const s = await window.claude.use('sample');
      if (!s) return;
      ai.sample = s;
      try { const lim = await s.limits(); ai.images = !!(lim && lim.images); } catch (e) { ai.images = false; }
      $('#photoCard').hidden = !ai.images;
      $('#aiToggleRow').hidden = false;
    } catch (e) {}
  }

  const AI_SPEC = `Return ONLY a JSON object, no prose, in this shape:
{"title": string, "servings": number or null, "ingredients": [string], "steps": [string], "notes": string}
Rules: each ingredient is one line with its quantity and unit as written (e.g. "2 cups flour", "1 lb chicken thighs, diced", "salt to taste"); split combined lines into separate items; drop section headings, hashtags, emojis and calls to action; never invent ingredients or amounts that are not in the source; steps are short imperative sentences in order; if there is no recipe, return empty arrays.`;

  async function aiExtract(text, images) {
    const prompt = images && images.length
      ? `Read the recipe in the attached image(s) (screenshots from recipe videos, posts, cookbooks or handwritten cards).\n${AI_SPEC}${text ? '\nExtra context from the user:\n' + text : ''}`
      : `Extract the recipe from this social media caption or pasted text.\n${AI_SPEC}\n\nTEXT:\n"""\n${text.slice(0, 12000)}\n"""`;
    const opts = { modelTier: 'default' };
    if (images && images.length) opts.images = images;
    let out;
    if (typeof ai.sample.json === 'function') {
      out = await ai.sample.json(prompt, opts);
    } else {
      const r = await ai.sample(prompt, opts);
      const m = String(r.text || '').match(/\{[\s\S]*\}/);
      out = m ? JSON.parse(m[0]) : null;
    }
    if (typeof out === 'string') { const m = out.match(/\{[\s\S]*\}/); out = m ? JSON.parse(m[0]) : null; }
    if (!out || typeof out !== 'object') throw new Error('No recipe found');
    return {
      title: String(out.title || 'Imported recipe').slice(0, 140),
      servings: Number(out.servings) || null,
      ingredients: (out.ingredients || []).map(String).filter(Boolean).map(C.parseIngredient),
      steps: (out.steps || []).map(String).filter(Boolean),
      notes: String(out.notes || ''),
    };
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
    if (view === 'import') setTimeout(() => { if (!$('#urlInput').value) $('#urlInput').focus({ preventScroll: true }); }, 50);
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-go]'); if (b) go(b.dataset.go); });

  /* ================= Recipes view ================= */
  function renderRecipes() {
    const q = state.query.toLowerCase();
    const sources = [...new Set(state.recipes.map((r) => r.source || 'manual'))];
    $('#filterChips').innerHTML = sources.length > 1
      ? ['all', ...sources].map((s) => `<button class="chip ${state.filter === s ? 'on' : ''}" data-f="${s}">${s === 'all' ? 'All' : esc(C.SOURCE_LABEL[s] || s)}</button>`).join('') : '';
    const list = state.recipes.filter((r) => (state.filter === 'all' || (r.source || 'manual') === state.filter) &&
      (!q || r.title.toLowerCase().includes(q) || (r.ingredients || []).some((i) => i.name.toLowerCase().includes(q))));
    $('#recipeGrid').innerHTML = list.map((r) => `
      <button class="rcard" data-id="${r.id}">${thumbHTML(r)}
        <div class="meta"><div class="t">${esc(r.title)}</div>
        <div class="s">${(r.ingredients || []).length} ingredients${r.totalTime ? ' · ' + fmtTime(r.totalTime) : ''}</div></div>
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
        <div class="rinfo">${src}${r.totalTime ? `<span class="pill">⏱ ${fmtTime(r.totalTime)}</span>` : ''}${r.author ? `<span class="pill">by ${esc(r.author)}</span>` : ''}</div>
        <div class="section-h"><h3>Ingredients</h3>
          <div class="stepper"><button data-s="-">−</button><span>${label}</span><button data-s="+">+</button></div></div>
        ${ings ? `<ul class="ing-list">${ings}</ul>` : '<p class="hint">No ingredients saved. Tap Edit to add some.</p>'}
        ${steps ? `<div class="section-h"><h3>Steps</h3></div><ol class="steps">${steps}</ol>` : ''}
        ${r.notes ? `<div class="section-h"><h3>Notes</h3></div><p style="line-height:1.55;white-space:pre-wrap">${esc(r.notes)}</p>` : ''}`,
        (r.ingredients || []).length ? `<button class="btn primary wide" id="addSel">Add to grocery list</button>` : '',
        `<div class="row"><button class="btn small ghost" id="planR">🗓️ Plan</button><button class="btn small ghost" id="editR">Edit</button></div>`);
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
      $('#editR').onclick = () => openEditor(JSON.parse(JSON.stringify(r)), { isNew: false });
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
      Paste that text below${ai.images ? ' or add a screenshot on the Import tab' : ''}.</div>
      <textarea class="input" id="helpText" rows="4" placeholder="Paste the caption, comment or recipe text">${esc(opts.caption || '')}</textarea>
      <button class="btn small" id="helpParse" style="margin-top:8px">Pull out ingredients</button>` : '';
    const ok = isNew && draft.ingredients.length ? `<div class="notice ok">Found ${draft.ingredients.length} ingredient${draft.ingredients.length === 1 ? '' : 's'}${draft.steps && draft.steps.length ? ` and ${draft.steps.length} steps` : ''}. Untick anything you already have.</div>` : '';

    openSheet(isNew ? 'New recipe' : 'Edit recipe', `
      ${draft.image ? thumbHTML(draft, 'hero') : '<div style="height:12px"></div>'}
      ${ok}${helpBox}
      <div class="ed-field"><label>Title</label><input class="input" id="edTitle" value="${esc(draft.title || '')}"></div>
      <div class="ed-field"><label>Servings</label><input class="input" id="edServ" inputmode="numeric" value="${esc(draft.servings || '')}" style="max-width:120px"></div>
      <div class="ed-field"><label>Good for <span class="muted">(Randomize picks from these)</span></label><div class="meal-tags" id="edMeals">${MEALS.map((m) => `<button type="button" class="chip ${(draft.meals || []).includes(m) ? 'on' : ''}" data-m="${m}">${MEAL_LABEL[m]}</button>`).join('')}</div></div>
      <div class="ed-field"><label>Ingredients</label><div id="edIngs">${rows()}</div>
        <button class="link" id="edAddIng">+ Add ingredient</button></div>
      <div class="ed-field"><label>Steps <span class="muted">(one per line)</span></label><textarea class="input" id="edSteps" rows="6">${esc((draft.steps || []).join('\n'))}</textarea></div>
      <div class="ed-field"><label>Notes</label><textarea class="input" id="edNotes" rows="3">${esc(draft.notes || '')}</textarea></div>
      <div class="ed-field"><label>Source link</label><input class="input" id="edSrc" value="${esc(draft.sourceUrl || '')}" placeholder="https://"></div>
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
    if (ai.sample && state.settings.useAI) {
      try { loading(true, 'Reading the recipe…'); const r = await aiExtract(text); if (r.ingredients.length) return r; }
      catch (e) { if (e && e.code === 'rate_limited') toast('Claude is busy — used the built-in parser'); }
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
      $('#urlNote').innerHTML = `Link import runs in the installed app (Android, iPhone, Windows, Mac, Linux). In this web version, open the ${esc(C.SOURCE_LABEL[source])} post, copy the caption${ai.images ? ' or take a screenshot' : ''}, and paste it below — the link is saved with the recipe.`;
      pendingSource = { url, source };
      $('#textInput').focus();
      return;
    }
    loading(true, `Importing from ${C.SOURCE_LABEL[source]}…`);
    try {
      const res = await C.importFromUrl(url, (u) => Platform.fetchText(u));
      loading(false);
      let draft = res.recipe;
      if (res.needsHelp && res.caption && ai.sample && state.settings.useAI) {
        try { const a = await parseText(res.caption); if (a.ingredients.length) { draft = { ...draft, ...a, title: a.title || draft.title }; res.needsHelp = false; } } catch (e) {}
      }
      openEditor(draft, { isNew: true, needsHelp: res.needsHelp, caption: res.caption });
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

  // photos (AI)
  let photos = [];
  function renderPhotos() {
    $('#photoThumbs').innerHTML = photos.map((p) => `<img src="${p.url}" alt="">`).join('');
    $('#importPhotoBtn').disabled = !photos.length;
  }
  function addPhotos(files) {
    [...files].filter((f) => f.type.startsWith('image/')).slice(0, 6 - photos.length).forEach((f) => photos.push({ file: f, url: URL.createObjectURL(f) }));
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
    if (!photos.length || !ai.sample) return;
    loading(true, 'Reading your screenshots…');
    try {
      const imgs = await Promise.all(photos.map((p) => shrink(p.file)));
      const thumb = await shrink(photos[0].file, 480, 0.6);
      const r = await aiExtract($('#textInput').value.trim(), imgs.map((x) => x.blob));
      loading(false);
      openEditor({ ...r, image: thumb.dataUrl, source: 'photo', sourceUrl: (pendingSource && pendingSource.url) || '' }, { isNew: true, needsHelp: !r.ingredients.length });
    } catch (e) {
      loading(false);
      toast(e && e.code === 'not_granted' ? 'Claude access wasn’t allowed' : 'Couldn’t read a recipe from those images', 3500);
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
    if (!$('#view-import').classList.contains('active') || !ai.images) return;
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
    data.recipes.filter((r) => r && r.id && !have.has(r.id)).forEach(saveRecipe);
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
  initCloud(); initAI(); checkShareIntent();
})();
