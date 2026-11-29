/* Saucebox AI layer: one interface over Claude (web version), Google Gemini, OpenRouter,
   Ollama and any OpenAI-compatible endpoint. Handles text, images and video. */
(function (root) {
  'use strict';

  const CFG_KEY = 'saucebox.ai';
  const DEFAULTS = {
    provider: 'auto',
    geminiKey: '', geminiModel: '',
    openrouterKey: '', openrouterModel: 'openrouter/free',
    ollamaUrl: 'http://localhost:11434', ollamaModel: 'llama3.2',
    customUrl: '', customKey: '', customModel: '',
    watchVideos: true,
  };
  const PROVIDERS = {
    claude: { label: 'Claude (built in)', video: 'frames', images: true },
    gemini: { label: 'Google Gemini', video: 'native', images: true },
    openrouter: { label: 'OpenRouter free models', video: 'frames', images: true },
    ollama: { label: 'Ollama (this computer)', video: false, images: false },
    custom: { label: 'Custom (OpenAI-compatible)', video: false, images: false },
  };
  const MAX_INLINE_VIDEO = 14 * 1024 * 1024; // keeps a Gemini request under its 20 MB inline limit

  /* ---------- helpers ---------- */
  function b64FromBlob(blob) {
    return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = rej; r.readAsDataURL(blob); });
  }
  function blobFromB64(b64, mime) {
    const bin = atob(b64); const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime || 'application/octet-stream' });
  }
  function parseJSON(text) {
    if (text && typeof text === 'object') return text;
    let t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    try { return JSON.parse(t); } catch (e) {}
    const start = t.indexOf('{');
    if (start < 0) return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < t.length; i++) {
      const c = t[i];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}') { depth--; if (!depth) { try { return JSON.parse(t.slice(start, i + 1)); } catch (e) { return null; } } }
    }
    return null;
  }

  /** Grab evenly spaced frames from a video so image-only models can "watch" it. */
  async function videoFrames(blob, count = 8, maxSide = 960) {
    const url = URL.createObjectURL(blob);
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
    try {
      await new Promise((res, rej) => {
        const to = setTimeout(() => rej(new Error('Video took too long to load')), 20000);
        v.onloadeddata = () => { clearTimeout(to); res(); };
        v.onerror = () => { clearTimeout(to); rej(new Error('This video format can’t be read here')); };
      });
      const dur = isFinite(v.duration) && v.duration > 0 ? v.duration : 10;
      const s = Math.min(1, maxSide / Math.max(v.videoWidth || maxSide, v.videoHeight || maxSide));
      const c = document.createElement('canvas');
      c.width = Math.round((v.videoWidth || 720) * s); c.height = Math.round((v.videoHeight || 1280) * s);
      const ctx = c.getContext('2d');
      const frames = [];
      for (let i = 0; i < count; i++) {
        const t = Math.min(dur - 0.05, dur * (i + 0.5) / count);
        await new Promise((res) => { const done = () => { v.removeEventListener('seeked', done); res(); }; v.addEventListener('seeked', done); v.currentTime = t; setTimeout(done, 3000); });
        ctx.drawImage(v, 0, 0, c.width, c.height);
        frames.push(await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.75)));
      }
      return { frames: frames.filter(Boolean), duration: dur };
    } finally { URL.revokeObjectURL(url); }
  }

  /**
   * createAI({ request, sample, sampleImages, canCallApis })
   *  request({url, method, headers, body}) -> {status, text}
   *  sample: Claude's sample() inside the Claude-hosted web version (or null)
   */
  function createAI(deps) {
    let cfg = { ...DEFAULTS };
    try { cfg = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(CFG_KEY) || '{}') }; } catch (e) {}
    const save = () => { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {} };

    function provider() {
      const p = cfg.provider;
      if (p !== 'auto') return isUsable(p) ? p : null;
      for (const c of ['claude', 'gemini', 'openrouter', 'custom', 'ollama']) if (isUsable(c)) return c;
      return null;
    }
    function isUsable(p) {
      if (p === 'claude') return !!deps.sample;
      if (!deps.canCallApis) return false;
      if (p === 'gemini') return !!cfg.geminiKey;
      if (p === 'openrouter') return !!cfg.openrouterKey;
      if (p === 'ollama') return !!(cfg.ollamaUrl && cfg.ollamaModel) && cfg.provider === 'ollama';
      if (p === 'custom') return !!(cfg.customUrl && cfg.customModel);
      return false;
    }
    function caps() {
      const p = provider();
      if (!p) return { ready: false, text: false, images: false, video: false };
      const info = PROVIDERS[p];
      const images = p === 'claude' ? !!deps.sampleImages : info.images;
      return { ready: true, provider: p, label: info.label, text: true, images, video: info.video === 'native' ? 'native' : (info.video === 'frames' && images ? 'frames' : false) };
    }

    /* ----- Gemini ----- */
    async function geminiModel() {
      if (cfg.geminiModel) return cfg.geminiModel;
      try {
        const cached = JSON.parse(localStorage.getItem('saucebox.geminiAuto') || 'null');
        if (cached && Date.now() - cached.at < 7 * 864e5) return cached.model;
      } catch (e) {}
      let pick = 'gemini-flash-latest';
      try {
        const r = await deps.request({ url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', headers: { 'x-goog-api-key': cfg.geminiKey } });
        const list = (parseJSON(r.text) || {}).models || [];
        const ver = (n) => { const m = n.match(/gemini-(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; };
        const ok = list.map((m) => ({ id: String(m.name || '').replace(/^models\//, ''), methods: m.supportedGenerationMethods || [] }))
          .filter((m) => m.methods.includes('generateContent') && /^gemini-[\d.]+-flash(-\d+)?$/.test(m.id))
          .sort((a, b) => ver(b.id) - ver(a.id));
        if (ok.length) pick = ok[0].id;
      } catch (e) {}
      try { localStorage.setItem('saucebox.geminiAuto', JSON.stringify({ model: pick, at: Date.now() })); } catch (e) {}
      return pick;
    }
    async function callGemini({ system, messages, images = [], video, json }) {
      const model = await geminiModel();
      const contents = messages.map((m, i) => {
        const parts = [];
        if (i === messages.length - 1 && m.role === 'user') {
          if (video && video.youtube) parts.push({ file_data: { file_uri: video.youtube } });
          if (video && video.base64) parts.push({ inline_data: { mime_type: video.mime || 'video/mp4', data: video.base64 } });
          images.forEach((im) => parts.push({ inline_data: { mime_type: im.mime, data: im.base64 } }));
        }
        parts.push({ text: m.content });
        return { role: m.role === 'assistant' ? 'model' : 'user', parts };
      });
      const body = { contents, generationConfig: { temperature: 0.4 } };
      if (system) body.systemInstruction = { parts: [{ text: system }] };
      if (json) body.generationConfig.responseMimeType = 'application/json';
      const r = await deps.request({ url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiKey }, body: JSON.stringify(body) });
      const j = parseJSON(r.text) || {};
      if (r.status >= 400 || j.error) {
        if (r.status === 404 && !cfg.geminiModel) { try { localStorage.removeItem('saucebox.geminiAuto'); } catch (e) {} }
        throw apiError(r.status, (j.error && j.error.message) || r.text);
      }
      const cand = (j.candidates || [])[0];
      const text = cand && cand.content && (cand.content.parts || []).map((p) => p.text || '').join('');
      if (!text) throw apiError(0, (cand && cand.finishReason) ? `Gemini stopped (${cand.finishReason})` : 'Gemini returned nothing');
      return text;
    }

    /* ----- OpenAI-compatible (OpenRouter, Ollama, custom) ----- */
    async function callOpenAI({ system, messages, images = [], json }, p) {
      const conf = {
        openrouter: { url: 'https://openrouter.ai/api/v1/chat/completions', key: cfg.openrouterKey, model: cfg.openrouterModel || 'openrouter/free' },
        ollama: { url: cfg.ollamaUrl.replace(/\/+$/, '') + '/v1/chat/completions', key: '', model: cfg.ollamaModel },
        custom: { url: cfg.customUrl.replace(/\/+$/, '').replace(/(\/chat\/completions)?$/, '/chat/completions'), key: cfg.customKey, model: cfg.customModel },
      }[p];
      const msgs = [];
      if (system) msgs.push({ role: 'system', content: system });
      messages.forEach((m, i) => {
        if (i === messages.length - 1 && images.length && PROVIDERS[p].images) {
          msgs.push({ role: 'user', content: [{ type: 'text', text: m.content }, ...images.map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.base64}` } }))] });
        } else msgs.push({ role: m.role, content: m.content });
      });
      const body = { model: conf.model, messages: msgs, temperature: 0.4 };
      if (json && p === 'ollama') body.response_format = { type: 'json_object' };
      const headers = { 'Content-Type': 'application/json' };
      if (conf.key) headers.Authorization = 'Bearer ' + conf.key;
      if (p === 'openrouter') { headers['HTTP-Referer'] = 'https://github.com/MacAttack1/saucebox'; headers['X-Title'] = 'Saucebox'; }
      const r = await deps.request({ url: conf.url, method: 'POST', headers, body: JSON.stringify(body) });
      const j = parseJSON(r.text) || {};
      if (r.status >= 400 || j.error) throw apiError(r.status, (j.error && (j.error.message || j.error)) || r.text);
      const text = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
      if (!text) throw apiError(0, 'The model returned nothing');
      return Array.isArray(text) ? text.map((x) => x.text || '').join('') : text;
    }

    /* ----- Claude (sample, web version only) ----- */
    async function callClaude({ system, messages, images = [] }) {
      const msgs = messages.map((m) => ({ role: m.role, content: m.content }));
      if (system) msgs[0] = { role: msgs[0].role, content: system + '\n\n' + msgs[0].content };
      const opts = { modelTier: 'default' };
      if (images.length) opts.images = images.map((im) => im.blob || blobFromB64(im.base64, im.mime));
      const r = await deps.sample(msgs.length === 1 ? msgs[0].content : msgs, opts);
      return r.text;
    }

    function apiError(status, msg) {
      const e = new Error(String(msg || 'AI request failed').slice(0, 300));
      e.status = status;
      if (status === 429 || /quota|rate.?limit|exhausted/i.test(msg)) e.code = 'rate_limited';
      if (status === 401 || status === 403 || /api key|unauthor|permission/i.test(msg)) e.code = 'bad_key';
      return e;
    }

    /**
     * generate({system, prompt | messages, images:[{blob}|{base64,mime}], video:{youtube}|{base64,mime}|{blob}, json})
     * Video is sent natively to Gemini, or turned into frames for image-capable models.
     */
    async function generate(opts) {
      const p = provider();
      if (!p) { const e = new Error('No AI set up'); e.code = 'no_ai'; throw e; }
      const messages = opts.messages || [{ role: 'user', content: opts.prompt }];
      let images = await Promise.all((opts.images || []).map(async (im) => im.base64 ? im : { blob: im.blob || im, mime: (im.blob || im).type || 'image/jpeg', base64: p === 'claude' ? null : await b64FromBlob(im.blob || im) }));
      let video = opts.video || null;
      const c = caps();
      if (video) {
        if (c.video === 'native') {
          if (video.blob) { if (video.blob.size > MAX_INLINE_VIDEO) throw Object.assign(new Error('That video is too big to send (keep it under ~14 MB)'), { code: 'too_big' }); video = { base64: await b64FromBlob(video.blob), mime: video.blob.type || 'video/mp4' }; }
          else if (video.base64 && video.base64.length * 0.75 > MAX_INLINE_VIDEO) throw Object.assign(new Error('That video is too big to send'), { code: 'too_big' });
        } else if (c.video === 'frames' && !video.youtube) {
          const blob = video.blob || blobFromB64(video.base64, video.mime || 'video/mp4');
          const { frames } = await videoFrames(blob, 8);
          const fr = await Promise.all(frames.map(async (f) => ({ blob: f, mime: 'image/jpeg', base64: p === 'claude' ? null : await b64FromBlob(f) })));
          images = [...fr, ...images];
          video = null;
        } else video = null;
      }
      const args = { system: opts.system, messages, images, video, json: !!opts.json };
      if (p === 'gemini') return callGemini(args);
      if (p === 'claude') return callClaude(args);
      return callOpenAI(args, p);
    }

    async function generateJSON(opts) {
      const text = await generate({ ...opts, json: true });
      const j = parseJSON(text);
      if (!j) { const e = new Error('The AI reply wasn’t in the expected format'); e.code = 'bad_json'; e.text = text; throw e; }
      return j;
    }

    return {
      get config() { return { ...cfg }; },
      setConfig(patch) { cfg = { ...cfg, ...patch }; save(); try { localStorage.removeItem('saucebox.geminiAuto'); } catch (e) {} },
      provider, caps, generate, generateJSON, videoFrames, b64FromBlob, blobFromB64, parseJSON,
      PROVIDERS, MAX_INLINE_VIDEO,
      async currentModel() { const p = provider(); if (p === 'gemini') return geminiModel(); if (p === 'openrouter') return cfg.openrouterModel; if (p === 'ollama') return cfg.ollamaModel; if (p === 'custom') return cfg.customModel; return ''; },
    };
  }

  root.SauceAI = { createAI, parseJSON, DEFAULTS };
})(window);
