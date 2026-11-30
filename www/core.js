/* Saucebox core: recipe extraction + ingredient parsing. Pure functions, no DOM. */
(function (root) {
  'use strict';

  const FRAC = { '½': 0.5, '⅓': 1 / 3, '⅔': 2 / 3, '¼': 0.25, '¾': 0.75, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875, '⅕': 0.2, '⅖': 0.4, '⅗': 0.6, '⅘': 0.8, '⅙': 1 / 6, '⅚': 5 / 6 };
  const FRAC_CHARS = Object.keys(FRAC).join('');

  // canonical unit -> aliases (lowercase unless case-sensitive list)
  const UNITS = {
    cup: ['cup', 'cups', 'c', 'c.'],
    tbsp: ['tablespoon', 'tablespoons', 'tbsp', 'tbsp.', 'tbs', 'tbs.', 'tbl', 'tbls'],
    tsp: ['teaspoon', 'teaspoons', 'tsp', 'tsp.', 'tsps'],
    oz: ['ounce', 'ounces', 'oz', 'oz.'],
    'fl oz': ['fl oz', 'fl. oz.', 'fluid ounce', 'fluid ounces'],
    lb: ['pound', 'pounds', 'lb', 'lb.', 'lbs', 'lbs.'],
    g: ['gram', 'grams', 'g', 'g.', 'gr'],
    kg: ['kilogram', 'kilograms', 'kg', 'kgs'],
    ml: ['milliliter', 'milliliters', 'millilitre', 'millilitres', 'ml', 'mls'],
    l: ['liter', 'liters', 'litre', 'litres', 'l'],
    qt: ['quart', 'quarts', 'qt', 'qts'],
    pt: ['pint', 'pints', 'pt', 'pts'],
    gal: ['gallon', 'gallons', 'gal'],
    pinch: ['pinch', 'pinches'],
    dash: ['dash', 'dashes'],
    clove: ['clove', 'cloves'],
    can: ['can', 'cans', 'tin', 'tins'],
    jar: ['jar', 'jars'],
    pkg: ['package', 'packages', 'pkg', 'pkgs', 'packet', 'packets', 'pack', 'packs', 'bag', 'bags', 'box', 'boxes'],
    stick: ['stick', 'sticks'],
    slice: ['slice', 'slices'],
    bunch: ['bunch', 'bunches'],
    sprig: ['sprig', 'sprigs'],
    head: ['head', 'heads'],
    piece: ['piece', 'pieces', 'pc', 'pcs'],
    handful: ['handful', 'handfuls'],
    stalk: ['stalk', 'stalks'],
    fillet: ['fillet', 'fillets'],
    scoop: ['scoop', 'scoops'],
    drop: ['drop', 'drops'],
  };
  const UNIT_LOOKUP = {};
  for (const [canon, list] of Object.entries(UNITS)) for (const a of list) UNIT_LOOKUP[a] = canon;
  const UNIT_CASE = { T: 'tbsp', t: 'tsp', Tbsp: 'tbsp', TBSP: 'tbsp', TSP: 'tsp' };
  const UNIT_KEYS = Object.keys(UNIT_LOOKUP).sort((a, b) => b.length - a.length);

  const NUM = `(?:\\d+\\s+\\d+\\/\\d+|\\d+\\s*[${FRAC_CHARS}]|\\d+\\/\\d+|\\d*\\.\\d+|\\d+|[${FRAC_CHARS}])`;
  const QTY_RE = new RegExp(`^(?:about|approx\\.?|approximately|~)?\\s*(${NUM})(?:\\s*(?:-|–|—|to)\\s*(${NUM}))?\\s*`, 'i');

  function numVal(s) {
    s = s.trim();
    let m;
    if ((m = s.match(/^(\d+)\s+(\d+)\/(\d+)$/))) return +m[1] + m[2] / m[3];
    if ((m = s.match(new RegExp(`^(\\d+)\\s*([${FRAC_CHARS}])$`)))) return +m[1] + FRAC[m[2]];
    if ((m = s.match(/^(\d+)\/(\d+)$/))) return m[2] == 0 ? null : m[1] / m[2];
    if (FRAC[s] != null) return FRAC[s];
    const n = parseFloat(s);
    return isNaN(n) ? null : n;
  }

  function cleanLine(s) {
    return String(s || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/^[\s•·▪︎▪️◦‣⁃∙\-–—*✅✔️☑️🔸🔹🔶🔷➡️👉▶️►●○■□◆◇★☆]+/u, '')
      .replace(/^\(?\d+[.)]\s+(?=[A-Za-z])/, (m) => m) // keep numbering decisions to caller
      .replace(/\s+/g, ' ')
      .trim();
  }

  function stripEmoji(s) {
    return s.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '').replace(/\s+/g, ' ').trim();
  }

  function singular(w) {
    if (/(ss|us|is)$/.test(w) || w.length <= 3) return w;
    if (/ies$/.test(w)) return w.slice(0, -3) + 'y';
    if (/(tomato|potato)es$/.test(w)) return w.slice(0, -2);
    if (/(ch|sh|x)es$/.test(w)) return w.slice(0, -2);
    if (/oes$/.test(w)) return w.slice(0, -1);
    if (/s$/.test(w)) return w.slice(0, -1);
    return w;
  }

  /** Parse one ingredient line -> {raw, qty, qtyMax, unit, name, note} */
  function parseIngredient(line) {
    const raw = stripEmoji(cleanLine(line)).replace(/^\d+[.)]\s+(?=\d)/, '');
    let rest = raw.replace(/[.;:!]+$/, '');
    let qty = null, qtyMax = null, unit = '';
    let pre = '';
    const jm = rest.match(/^(juice|zest|juice and zest|zest and juice) of\s+(.+)$/i);
    if (jm) { pre = jm[1].toLowerCase(); rest = jm[2]; }
    const m = rest.match(QTY_RE);
    if (m && m[1]) {
      qty = numVal(m[1]);
      qtyMax = m[2] ? numVal(m[2]) : null;
      rest = rest.slice(m[0].length);
      // "2 (14 oz) cans tomatoes" -> keep parenthetical as note
    }
    let paren = '';
    const pm = rest.match(/^\(([^)]*)\)\s*/);
    if (pm && qty != null) { paren = pm[1]; rest = rest.slice(pm[0].length); }
    // unit (case-sensitive single letters first)
    const cs = rest.match(/^(T|t|Tbsp|TBSP|TSP)\b\.?\s+/);
    if (qty != null && cs) { unit = UNIT_CASE[cs[1]]; rest = rest.slice(cs[0].length); }
    else {
      const lower = rest.toLowerCase();
      for (const k of UNIT_KEYS) {
        if (lower.startsWith(k)) {
          const next = lower.charAt(k.length);
          if (next === '' || /[\s,.)]/.test(next)) {
            if (k.length <= 2 && qty == null) continue; // "g" alone without qty is ambiguous
            if (k === 'c' && !/^c\.?\s/i.test(rest)) continue;
            unit = UNIT_LOOKUP[k];
            rest = rest.slice(k.length).replace(/^\.?\s*/, '');
            break;
          }
        }
      }
    }
    rest = rest.replace(/^of\s+/i, '').trim();
    let name = rest, note = paren;
    const parens = name.match(/\(([^)]*)\)/g);
    if (parens) { note = [note, ...parens.map((p) => p.slice(1, -1))].filter(Boolean).join('; '); name = name.replace(/\([^)]*\)/g, ' '); }
    const ci = name.indexOf(',');
    if (ci > 0) { note = [name.slice(ci + 1).trim(), note].filter(Boolean).join('; '); name = name.slice(0, ci); }
    const tm = name.match(/\s*\b(to taste|for garnish|for serving|optional|as needed)\b\s*$/i);
    if (tm) { note = [tm[1].toLowerCase(), note].filter(Boolean).join('; '); name = name.slice(0, tm.index); }
    if (pre) note = [pre, note].filter(Boolean).join('; ');
    name = name.replace(/\s+/g, ' ').replace(/[\s,.;:-]+$/, '').trim();
    if (!name) name = raw;
    return { raw, qty, qtyMax, unit, name, note };
  }

  function formatQty(n) {
    if (n == null || isNaN(n)) return '';
    const whole = Math.floor(n + 1e-9);
    const f = n - whole;
    const cands = [[0, ''], [1 / 8, '⅛'], [1 / 4, '¼'], [1 / 3, '⅓'], [3 / 8, '⅜'], [1 / 2, '½'], [5 / 8, '⅝'], [2 / 3, '⅔'], [3 / 4, '¾'], [7 / 8, '⅞'], [1, '']];
    let best = cands[0], bd = 9;
    for (const c of cands) { const d = Math.abs(f - c[0]); if (d < bd) { bd = d; best = c; } }
    if (bd > 0.04 && n < 20) return String(Math.round(n * 100) / 100);
    const w = best[0] === 1 ? whole + 1 : whole;
    if (n >= 20) return String(Math.round(n));
    return (w ? String(w) : '') + best[1] || '0';
  }

  function ingredientText(ing, scale = 1) {
    if (ing.qty == null) return ing.name + (ing.note ? `, ${ing.note}` : '');
    const q = formatQty(ing.qty * scale) + (ing.qtyMax != null ? '–' + formatQty(ing.qtyMax * scale) : '');
    let u = ing.unit || '';
    const many = ing.qty * scale > 1;
    if (u && many && ['cup', 'clove', 'can', 'jar', 'stick', 'slice', 'sprig', 'head', 'piece', 'pinch', 'handful', 'stalk', 'fillet', 'scoop', 'drop', 'bunch', 'dash'].includes(u)) u += /(ch|sh)$/.test(u) ? 'es' : 's';
    return [q, u, ing.name].filter(Boolean).join(' ') + (ing.note ? `, ${ing.note}` : '');
  }

  /* ---------- grocery categories ---------- */
  const CATS = [
    ['frozen', ['frozen', 'ice cream', 'ice']],
    ['spices', ['salt and pepper', 'salt & pepper', 'salt', 'black pepper', 'pepper flakes', 'peppercorn', 'ground pepper', 'white pepper', 'cayenne', 'cumin', 'paprika', 'oregano', 'dried thyme', 'thyme', 'cinnamon', 'chili powder', 'chilli powder', 'garlic powder', 'onion powder', 'nutmeg', 'bay leaf', 'bay leaves', 'seasoning', 'turmeric', 'curry powder', 'garam masala', 'coriander', 'italian seasoning', 'red pepper flake', 'allspice', 'cloves ground', 'cardamom', 'smoked paprika', 'msg', 'old bay', 'everything bagel']],
    ['pantry', ['broth', 'stock', 'bouillon', 'peanut butter', 'coconut milk', 'canned', 'tomato paste', 'tomato sauce', 'crushed tomato', 'diced tomato', 'noodle', 'pasta', 'spaghetti', 'penne', 'macaroni', 'rice', 'quinoa', 'couscous', 'flour', 'sugar', 'brown sugar', 'powdered sugar', 'oil', 'olive oil', 'vinegar', 'soy sauce', 'sauce', 'honey', 'maple syrup', 'syrup', 'oats', 'baking soda', 'baking powder', 'cornstarch', 'corn starch', 'yeast', 'vanilla', 'chocolate', 'cocoa', 'chips', 'nuts', 'almond', 'walnut', 'pecan', 'peanut', 'cashew', 'beans', 'chickpea', 'lentil', 'ketchup', 'mustard', 'mayo', 'mayonnaise', 'sriracha', 'salsa', 'breadcrumb', 'panko', 'cracker', 'raisin', 'sesame seed', 'tahini', 'gochujang', 'miso', 'fish sauce', 'hoisin', 'worcestershire', 'jam', 'jelly', 'cereal', 'gelatin', 'condensed milk', 'evaporated milk', 'coconut', 'wine', 'beer']],
    ['meat', ['chicken', 'beef', 'pork', 'bacon', 'sausage', 'turkey', 'lamb', 'shrimp', 'prawn', 'salmon', 'fish', 'tuna', 'cod', 'tilapia', 'steak', 'ground', 'ham', 'prosciutto', 'chorizo', 'pepperoni', 'salami', 'brisket', 'rib', 'veal', 'duck', 'crab', 'lobster', 'scallop', 'mussel', 'clam', 'anchovy', 'thigh', 'breast', 'drumstick', 'wing', 'meatball', 'hot dog']],
    ['dairy', ['milk', 'butter', 'cheese', 'cream', 'yogurt', 'yoghurt', 'egg', 'parmesan', 'parmigiano', 'mozzarella', 'cheddar', 'feta', 'ricotta', 'half-and-half', 'half and half', 'buttermilk', 'ghee', 'mascarpone', 'cream cheese', 'sour cream', 'cottage cheese', 'gruyere', 'brie', 'goat cheese', 'whipped topping']],
    ['bakery', ['bread', 'bun', 'tortilla', 'pita', 'baguette', 'croissant', 'roll', 'naan', 'bagel', 'english muffin', 'sourdough', 'brioche', 'wrap', 'taco shell', 'pie crust', 'puff pastry']],
    ['produce', ['onion', 'garlic', 'tomato', 'lettuce', 'spinach', 'potato', 'carrot', 'celery', 'bell pepper', 'pepper', 'jalapeño', 'jalapeno', 'chili', 'chile', 'lemon', 'lime', 'orange', 'apple', 'banana', 'avocado', 'cilantro', 'parsley', 'basil', 'mint', 'dill', 'rosemary', 'sage', 'chive', 'ginger', 'scallion', 'green onion', 'spring onion', 'shallot', 'leek', 'mushroom', 'zucchini', 'squash', 'broccoli', 'cauliflower', 'cucumber', 'kale', 'cabbage', 'arugula', 'berry', 'berries', 'strawberr', 'blueberr', 'raspberr', 'grape', 'mango', 'pineapple', 'peach', 'pear', 'corn', 'pea', 'green bean', 'asparagus', 'eggplant', 'sweet potato', 'radish', 'beet', 'herb', 'lemongrass', 'bok choy', 'sprout', 'okra', 'plantain', 'fruit', 'veggie', 'vegetable', 'salad']],
  ];
  const CAT_LABEL = { produce: 'Produce', meat: 'Meat & Seafood', dairy: 'Dairy & Eggs', bakery: 'Bakery', pantry: 'Dry goods & sauces', spices: 'Spices & Seasonings', frozen: 'Frozen', other: 'Other' };
  const CAT_ORDER = ['produce', 'meat', 'dairy', 'bakery', 'pantry', 'spices', 'frozen', 'other'];
  const CAT_RES = CATS.map(([c, words]) => [c, words.map((w) => new RegExp(`\\b${w.replace(/[-]/g, '[- ]?')}(?:e?s)?\\b`, 'i'))]);

  function categorize(name) {
    const n = String(name || '').toLowerCase();
    if (/\b(frozen)\b/.test(n)) return 'frozen';
    // longest keyword match wins, ties by list order
    let best = 'other', bestLen = 0;
    for (const [c, res] of CAT_RES) {
      for (const re of res) {
        const m = n.match(re);
        if (m && m[0].length > bestLen) { best = c; bestLen = m[0].length; }
      }
    }
    return best;
  }

  function groceryKey(name, unit) {
    const n = String(name).toLowerCase().replace(/\b(fresh|large|small|medium|chopped|diced|minced|sliced|finely|roughly|thinly|organic|boneless|skinless|ripe|whole|freshly|grated|shredded|optional)\b/g, '').replace(/[^a-z\s'-]/g, '').replace(/\s+/g, ' ').trim();
    return n.split(' ').map(singular).join(' ') + '|' + (unit || '');
  }

  /* ---------- HTML helpers (regex based so this runs anywhere) ---------- */
  function decodeEntities(s) {
    if (!s) return '';
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', frac12: '½', frac14: '¼', frac34: '¾', deg: '°', hellip: '…', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', eacute: 'é', egrave: 'è', ntilde: 'ñ', reg: '®', trade: '™', copy: '©' };
    return String(s)
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
      .replace(/&([a-z0-9]+);/gi, (m, n) => (named[n.toLowerCase()] != null ? named[n.toLowerCase()] : m));
  }

  function getMeta(html, key) {
    const re1 = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${key.replace(/[:.]/g, '\\$&')}["'][^>]*>`, 'i');
    const tag = (html.match(re1) || [])[0];
    if (!tag) return '';
    const c = tag.match(/content=(?:"([^"]*)"|'([^']*)')/i);
    return c ? decodeEntities(c[1] != null ? c[1] : c[2]) : '';
  }

  function getTitle(html) {
    return getMeta(html, 'og:title') || decodeEntities(((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim());
  }

  function findRecipeNodes(node, out) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((n) => findRecipeNodes(n, out)); return; }
    const t = node['@type'];
    const types = Array.isArray(t) ? t : [t];
    if (types.some((x) => String(x).toLowerCase() === 'recipe')) out.push(node);
    for (const k of ['@graph', 'mainEntity', 'mainEntityOfPage', 'itemListElement', 'item']) if (node[k]) findRecipeNodes(node[k], out);
  }

  function extractJsonLdRecipes(html) {
    const out = [];
    const re = /<script[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html))) {
      let txt = m[1].trim().replace(/^<!\[CDATA\[|\]\]>$/g, '');
      let data;
      try { data = JSON.parse(txt); } catch (e) {
        try { data = JSON.parse(txt.replace(/[\u0000-\u001F]+/g, ' ')); } catch (e2) { continue; }
      }
      findRecipeNodes(data, out);
    }
    return out;
  }

  function asText(v) {
    if (v == null) return '';
    if (typeof v === 'string') return decodeEntities(v).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (typeof v === 'number') return String(v);
    if (Array.isArray(v)) return asText(v[0]);
    if (typeof v === 'object') return asText(v.text || v.name || v['@value'] || v.url || '');
    return '';
  }

  function flattenInstructions(v, out = []) {
    if (!v) return out;
    if (typeof v === 'string') {
      const t = asText(v);
      t.split(/\n+|(?<=\.)\s+(?=\d+\.\s)/).map((s) => s.trim()).filter(Boolean).forEach((s) => out.push(s));
      return out;
    }
    if (Array.isArray(v)) { v.forEach((x) => flattenInstructions(x, out)); return out; }
    if (typeof v === 'object') {
      const type = String(v['@type'] || '');
      if (/HowToSection/i.test(type)) {
        if (v.name) out.push('## ' + asText(v.name));
        flattenInstructions(v.itemListElement || v.steps, out);
      } else if (v.itemListElement) flattenInstructions(v.itemListElement, out);
      else { const t = asText(v.text || v.name); if (t) out.push(t); }
    }
    return out;
  }

  function imageUrl(img) {
    if (!img) return '';
    if (typeof img === 'string') return img;
    if (Array.isArray(img)) return imageUrl(img[img.length > 1 ? 1 : 0]) || imageUrl(img[0]);
    return img.url || img.contentUrl || '';
  }

  function parseServings(y) {
    const s = asText(Array.isArray(y) ? y.find((x) => /\d/.test(String(x))) || y[0] : y);
    const m = s.match(/\d+/);
    return m ? +m[0] : null;
  }

  function isoDuration(d) {
    const m = String(d || '').match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?/i);
    if (!m) return null;
    const mins = (+m[1] || 0) * 1440 + (+m[2] || 0) * 60 + (+m[3] || 0);
    return mins || null;
  }

  function recipeFromLd(ld, url) {
    const ingredients = (ld.recipeIngredient || ld.ingredients || []);
    const list = (Array.isArray(ingredients) ? ingredients : [ingredients]).map(asText).filter(Boolean);
    return {
      title: asText(ld.name) || 'Untitled recipe',
      image: imageUrl(ld.image),
      servings: parseServings(ld.recipeYield),
      totalTime: isoDuration(ld.totalTime) || ((isoDuration(ld.prepTime) || 0) + (isoDuration(ld.cookTime) || 0)) || null,
      ingredients: list.map(parseIngredient),
      steps: flattenInstructions(ld.recipeInstructions),
      notes: '',
      sourceUrl: url || asText(ld.url),
      author: asText(ld.author),
    };
  }

  function microdataIngredients(html) {
    const out = [];
    const re = /<[^>]+itemprop=["'](?:recipeIngredient|ingredients)["'][^>]*>([\s\S]*?)<\/(?:li|span|p|div)>/gi;
    let m;
    while ((m = re.exec(html))) { const t = asText(m[1]); if (t) out.push(t); }
    return out;
  }

  /* ---------- free-text (captions, pasted text) ---------- */
  const ING_HDR = /^(?:ingredients?|you(?:'|’)?ll need|you will need|you need|what you(?:'|’)?ll need|what you need|shopping list|for the [\w\s]+:?|ingredientes)\s*[:：-]?\s*/i;
  const STEP_HDR = /^(?:instructions?|directions?|method|steps?|how to make(?: it)?|preparation|prep|to make|procedure|instrucciones)\s*[:：-]?\s*/i;
  const STOP_HDR = /^(?:notes?|tips?|nutrition|macros|calories|follow|save this|recipe below|link in bio)\b/i;

  const STEP_VERB = /^(?:\d+[.)]\s*)?(bake|cook|mix|stir|preheat|add|combine|whisk|pour|serve|place|season|blend|fold|simmer|boil|chop|toss|top|heat|fry|air[ -]?fry|grill|roast|marinate|let|transfer|garnish|enjoy|bring|reduce|cover|remove|spread|sprinkle|drizzle|layer)\b/i;
  function looksLikeIngredient(line) {
    const l = line.trim();
    if (!l || l.length > 120) return false;
    if (/^(step\s*\d|\d+[.)]\s+[A-Z][a-z]+\s+(the|a|an|it|in|to|until|for|and|your)\b)/i.test(l)) return false;
    const p = parseIngredient(l);
    if (p.qty != null && p.name && p.name.length < 70 && !/^(minutes?|mins?|hours?|hrs?|seconds?|degrees?|°)/i.test(p.name)) return true;
    if (/^(salt|pepper|salt and pepper|salt & pepper|oil|water|ice)\b/i.test(l) && l.length < 40) return true;
    if (/\bto taste\b|\bfor garnish\b|\bfor serving\b|\boptional\b/i.test(l) && l.length < 60) return true;
    return false;
  }

  function splitInline(text) {
    // turn "Ingredients: 2 cups flour, 1 tsp salt, 3 eggs" or bullet runs into lines
    return text
      .replace(/\r/g, '')
      .replace(/\s*(?:[•·▪︎▪️✅✔️☑️🔸🔹➡️👉●▫️◽️]|\s-\s)\s*/gu, '\n')
      .replace(/([^\n])\s+(?=(?:ingredients?|instructions?|directions?|method|steps?)\s*[:：])/gi, '$1\n')
      .replace(/((?:ingredients?|instructions?|directions?|method|steps?)\s*[:：])\s*/gi, '$1\n')
      .replace(/([.!?])\s+(?=\d+[.)]\s+[A-Z])/g, '$1\n');
  }

  function parseRecipeText(text, opts = {}) {
    let t = decodeEntities(String(text || '')).replace(/#[\p{L}\p{N}_]+/gu, '').replace(/@[\w.]+/g, '');
    t = splitInline(t);
    let lines = t.split('\n').map((s) => s.trim()).filter(Boolean);
    // explode comma-separated ingredient runs on one line
    const exploded = [];
    for (const l of lines) {
      if (l.length > 15 && (l.match(/,/g) || []).length >= 1 && /\d/.test(l)) {
        const parts = l.split(/,\s*(?=(?:\d|[½⅓⅔¼¾⅛]|a |an |one |two |three |salt|pepper))/i);
        if (parts.length >= 2 && parts.filter(looksLikeIngredient).length >= Math.ceil(parts.length * 0.6)) { exploded.push(...parts); continue; }
      }
      exploded.push(l);
    }
    lines = exploded;

    let title = opts.title || '';
    const ingredients = [], steps = [];
    let mode = 'auto';
    let sawHeader = false;
    for (let i = 0; i < lines.length; i++) {
      let l = cleanLine(lines[i]);
      const plain = stripEmoji(l);
      if (!plain) continue;
      if (ING_HDR.test(plain) && plain.replace(ING_HDR, '').length < 3) { mode = 'ing'; sawHeader = true; continue; }
      if (/^for the [\w\s]+:$/i.test(plain) && mode === 'ing') { continue; }
      if (STEP_HDR.test(plain) && plain.replace(STEP_HDR, '').length < 3) { mode = 'step'; sawHeader = true; continue; }
      if (STOP_HDR.test(plain) && plain.length < 40) { mode = 'stop'; continue; }
      if (mode === 'stop') continue;
      if (!title && i === 0 && !looksLikeIngredient(plain) && plain.length < 90) { title = plain.replace(/[:!.]+$/, ''); continue; }
      if (mode === 'ing') {
        if (STEP_VERB.test(plain) && !looksLikeIngredient(plain)) { mode = 'step'; steps.push(plain.replace(/^\d+[.)]\s*/, '')); }
        else if (looksLikeIngredient(plain) || plain.length < 50) ingredients.push(parseIngredient(plain));
        else { mode = 'step'; steps.push(plain.replace(/^\d+[.)]\s*/, '')); }
      } else if (mode === 'step') {
        steps.push(plain.replace(/^(?:step\s*)?\d+[.):]\s*/i, ''));
      } else {
        if (looksLikeIngredient(plain)) ingredients.push(parseIngredient(plain));
        else if (/^(?:step\s*)?\d+[.):]\s+/i.test(plain) || (plain.length > 40 && /\b(add|mix|stir|cook|bake|preheat|combine|heat|whisk|pour|serve|place|season|blend|fold|simmer|boil|chop|toss|top)\b/i.test(plain))) steps.push(plain.replace(/^(?:step\s*)?\d+[.):]\s*/i, ''));
      }
    }
    return { title: title || 'Imported recipe', ingredients, steps, sawHeader };
  }

  /* ---------- source detection & URL import ---------- */
  function detectSource(url) {
    const u = String(url || '').toLowerCase();
    if (/tiktok\.com/.test(u)) return 'tiktok';
    if (/instagram\.com|instagr\.am/.test(u)) return 'instagram';
    if (/youtube\.com|youtu\.be/.test(u)) return 'youtube';
    if (/pinterest\.|pin\.it/.test(u)) return 'pinterest';
    if (/facebook\.com|fb\.watch|fb\.com/.test(u)) return 'facebook';
    if (/(^|\.)x\.com|twitter\.com/.test(u)) return 'x';
    return 'web';
  }
  const SOURCE_LABEL = { tiktok: 'TikTok', instagram: 'Instagram', youtube: 'YouTube', pinterest: 'Pinterest', facebook: 'Facebook', x: 'X', web: 'Web', text: 'Pasted', photo: 'Photo', manual: 'Manual' };

  function extractUrl(s) {
    const m = String(s || '').match(/https?:\/\/[^\s<>"']+/i);
    return m ? m[0].replace(/[).,;!?]+$/, '') : '';
  }

  function youtubeDescription(html) {
    const m = html.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/);
    if (!m) return '';
    try { return JSON.parse('"' + m[1] + '"'); } catch (e) { return m[1].replace(/\\n/g, '\n'); }
  }

  function canonicalYouTube(url) {
    const m = String(url).match(/(?:youtu\.be\/|v=|shorts\/|embed\/|live\/)([\w-]{11})/);
    return m ? 'https://www.youtube.com/watch?v=' + m[1] : url;
  }

  /* ---------- Facebook & Instagram ---------- */
  function jsonUnescape(raw) {
    try { return JSON.parse('"' + raw + '"'); } catch (e) { return String(raw).replace(/\\\//g, '/').replace(/\\u0025/g, '%').replace(/\\"/g, '"'); }
  }
  function grabJSONString(html, keys) {
    for (const k of keys) {
      const m = html.match(new RegExp(`"${k}":"((?:[^"\\\\]|\\\\.)+)"`));
      if (m) return jsonUnescape(m[1]);
    }
    return '';
  }
  // Generic text Facebook/Instagram put in previews when they hide the real post
  const BOILERPLATE = /^(log ?in|sign up|see posts, photos and more on facebook|facebook helps you connect|create an account or log in|welcome back|instagram photos and videos|.*\blog into facebook\b)/i;
  const cleanCaption = (t) => { t = String(t || '').trim(); return !t || BOILERPLATE.test(t) ? '' : t; };
  function looksLikeLoginWall(html) {
    return /id="login_form"|name="login_source"|\/login\/\?next=|"loginRedirect"|You must log in to continue|Log in to Facebook|Log into Facebook/i.test(html);
  }

  /** The post text: the top-level "text" inside the first "message":{...} object that has one. */
  function messageText(html) {
    let from = 0;
    for (let tries = 0; tries < 20; tries++) {
      const start = html.indexOf('"message":{', from);
      if (start < 0) return '';
      let i = start + 10, depth = 0, inStr = false, esc = false;
      for (; i < html.length && i < start + 200000; i++) {
        const c = html[i];
        if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
        if (c === '"') {
          if (depth === 1 && html.startsWith('"text":"', i)) {
            const m = html.slice(i + 8).match(/^((?:[^"\\]|\\.)*)"/);
            if (m && m[1]) return jsonUnescape(m[1]);
          }
          inStr = true; continue;
        }
        if (c === '{') depth++; else if (c === '}') { depth--; if (!depth) break; }
      }
      from = start + 11;
    }
    return '';
  }

  /** Facebook reels/videos: caption + video file from a page (public reel page or the public embed). */
  function facebookData(html) {
    const out = { caption: '', video: '', title: '', image: '' };
    if (!html) return out;
    out.video = grabJSONString(html, ['browser_native_hd_url', 'browser_native_sd_url', 'playable_url_quality_hd', 'playable_url', 'hd_src_no_ratelimit', 'hd_src', 'sd_src_no_ratelimit', 'sd_src'])
      || getMeta(html, 'og:video:secure_url') || getMeta(html, 'og:video:url') || getMeta(html, 'og:video');
    out.caption = cleanCaption(getMeta(html, 'og:description'))
      || cleanCaption(messageText(html))
      || cleanCaption(grabJSONString(html, ['accessibility_caption']).replace(/^May be an image of.*$/i, ''));
    // the embed page shows the post text in the markup
    if (!out.caption) {
      const userText = html.match(/<div[^>]+data-testid="post_message"[^>]*>([\s\S]*?)<\/div>/i) || html.match(/<div class="[^"]*userContent[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      if (userText) out.caption = cleanCaption(decodeEntities(userText[1].replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>\s*<p[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').trim());
    }
    const t = getTitle(html);
    out.title = /^(facebook|log in|watch)\b/i.test(t) ? '' : t.replace(/\s*\|\s*Facebook.*$/i, '');
    out.image = getMeta(html, 'og:image');
    return out;
  }

  /** Instagram public embed page (instagram.com/p/<code>/embed/captioned/). */
  function instagramEmbedData(html) {
    const out = { caption: '', video: '', image: '' };
    if (!html) return out;
    const cap = html.match(/<div class="Caption"[^>]*>([\s\S]*?)<div class="CaptionComments/i) || html.match(/<div class="Caption"[^>]*>([\s\S]*?)<\/div>/i);
    if (cap) {
      out.caption = cleanCaption(decodeEntities(cap[1].replace(/<a[^>]*class="CaptionUsername"[^>]*>[\s\S]*?<\/a>/i, '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim());
    }
    if (!out.caption) out.caption = cleanCaption(grabJSONString(html, ['caption']));
    out.video = grabJSONString(html, ['video_url']);
    out.image = getMeta(html, 'og:image');
    return out;
  }
  const instagramCode = (url) => (String(url).match(/instagram\.com\/(?:[\w.]+\/)?(?:p|reel|reels|tv)\/([\w-]+)/i) || [])[1] || '';

  /** TikTok embeds the post (caption + video address) as JSON in the page. */
  function tiktokData(html) {
    const out = { desc: '', video: '', cover: '' };
    const grab = (id) => { const m = html.match(new RegExp(`<script[^>]+id="${id}"[^>]*>([\\s\\S]*?)<\/script>`)); if (!m) return null; try { return JSON.parse(m[1]); } catch (e) { return null; } };
    let item = null;
    const u = grab('__UNIVERSAL_DATA_FOR_REHYDRATION__');
    if (u) { const scope = u.__DEFAULT_SCOPE__ || {}; const d = scope['webapp.video-detail'] || scope['webapp.reflow.video.detail'] || {}; item = d.itemInfo && d.itemInfo.itemStruct; }
    if (!item) { const s = grab('SIGI_STATE'); if (s && s.ItemModule) item = Object.values(s.ItemModule)[0]; }
    if (item) {
      out.desc = item.desc || '';
      const v = item.video || {};
      out.video = v.playAddr || v.downloadAddr || (v.bitrateInfo && v.bitrateInfo[0] && v.bitrateInfo[0].PlayAddr && v.bitrateInfo[0].PlayAddr.UrlList && v.bitrateInfo[0].PlayAddr.UrlList[0]) || '';
      out.cover = v.cover || v.originCover || '';
    }
    return out;
  }

  function firstExternalLink(text) {
    const urls = String(text || '').match(/https?:\/\/[^\s<>"']+/gi) || [];
    return urls.find((u) => !/(tiktok|instagram|youtube|youtu\.be|facebook|pinterest|linktr\.ee|bit\.ly\/?$)/i.test(u)) || '';
  }

  /**
   * importFromUrl(url, fetchText) -> {recipe, caption, needsHelp}
   * fetchText(url, opts) must return the response body as text (CORS-free in native/desktop).
   */
  async function importFromUrl(url, fetchText) {
    const source = detectSource(url);
    let caption = '', title = '', image = '', author = '';

    if (source === 'tiktok') {
      try {
        const j = JSON.parse(await fetchText('https://www.tiktok.com/oembed?url=' + encodeURIComponent(url)));
        caption = j.title || ''; author = j.author_name || ''; image = j.thumbnail_url || '';
      } catch (e) { /* fall through to page */ }
    }

    let html = '';
    let video = null;
    if (source === 'youtube') video = { youtube: canonicalYouTube(url) };
    if ((!caption || source === 'web' || source === 'pinterest') && source !== 'facebook' && source !== 'instagram') {
      html = await fetchText(url);
    } else if (source === 'tiktok') {
      // caption came from oEmbed; the page is still worth a try for the video file
      try { html = await fetchText(url); } catch (e) { html = ''; }
    }
    let reason = '';
    if (source === 'facebook') {
      // 1) the reel/post page itself  2) Facebook's public embed (made for showing posts on other sites)
      let fb = { caption: '', video: '', title: '', image: '' };
      let wall = false;
      try { html = await fetchText(url); fb = facebookData(html); wall = looksLikeLoginWall(html); } catch (e) { html = ''; }
      if (!fb.caption || !fb.video) {
        // share links redirect signed-out visitors to the login page, which carries the real address in ?next=
        const nextMatch = html.match(/[?&](?:amp;)?next=(https?(?:%3A|:)[^"&\s]+)/i);
        let nextUrl = '';
        if (nextMatch) { try { nextUrl = decodeURIComponent(nextMatch[1]); } catch (e) {} }
        if (!/facebook\.com\/(reel|watch|[^/]+\/videos|video)/i.test(nextUrl)) nextUrl = '';
        const canon = getMeta(html, 'og:url') || ((html.match(/<link rel="canonical" href="([^"]+)"/) || [])[1]) || nextUrl || url;
        try {
          const embedHtml = await fetchText('https://www.facebook.com/plugins/video.php?show_text=true&width=500&href=' + encodeURIComponent(decodeEntities(canon)));
          const e = facebookData(embedHtml);
          fb = { caption: fb.caption || e.caption, video: fb.video || e.video, title: fb.title || e.title, image: fb.image || e.image };
          if (!e.caption && !e.video && !wall) wall = looksLikeLoginWall(embedHtml);
        } catch (e) { /* embed blocked */ }
      }
      caption = fb.caption; title = fb.title; image = fb.image;
      if (fb.video) video = { url: fb.video, referer: 'https://www.facebook.com/' };
      if (!caption && !video) reason = wall ? 'facebook_login' : 'facebook_empty';
      html = ''; // handled; skip the generic page parsing below
    }
    if (source === 'instagram') {
      const code = instagramCode(url);
      if (code) {
        try {
          const ig = instagramEmbedData(await fetchText(`https://www.instagram.com/p/${code}/embed/captioned/`));
          if (ig.caption) caption = ig.caption;
          if (ig.video) video = { url: ig.video, referer: 'https://www.instagram.com/' };
          if (ig.image) image = image || ig.image;
        } catch (e) { /* fall back to the post page */ }
      }
      if (!caption || !video) {
        try { html = await fetchText(url); } catch (e) { html = ''; }
        if (!caption) caption = cleanCaption(getMeta(html, 'og:description'));
        if (!caption && !video && looksLikeLoginWall(html)) reason = 'instagram_login';
        if (!image) image = getMeta(html, 'og:image');
        if (!title) title = getTitle(html);
      }
      if (!video && html) { const v = getMeta(html, 'og:video:secure_url') || getMeta(html, 'og:video'); if (v) video = { url: v, referer: url }; }
      html = '';
    }
    if (html && source === 'tiktok') {
      const t = tiktokData(html);
      if (t.desc && t.desc.length > caption.length) caption = t.desc;
      if (t.video) video = { url: t.video, referer: url };
      if (!image && t.cover) image = t.cover;
    }
    if (html && !video && ['instagram', 'facebook', 'x'].includes(source)) {
      const v = getMeta(html, 'og:video:secure_url') || getMeta(html, 'og:video:url') || getMeta(html, 'og:video');
      if (v) video = { url: v, referer: url };
    }

    if (html) {
      const lds = extractJsonLdRecipes(html);
      if (lds.length) {
        const r = recipeFromLd(lds[0], source === 'web' ? url : asText(lds[0].url) || url);
        r.source = source; r.sourceUrl = url;
        if (r.ingredients.length) return { recipe: r, structured: true };
      }
      const micro = microdataIngredients(html);
      if (micro.length >= 2) {
        return { structured: true, recipe: { title: getTitle(html), image: getMeta(html, 'og:image'), servings: null, ingredients: micro.map(parseIngredient), steps: [], notes: '', sourceUrl: url, source } };
      }
      title = title || getTitle(html);
      image = image || getMeta(html, 'og:image');
      if (source === 'youtube') caption = youtubeDescription(html) || getMeta(html, 'og:description');
      else if (!caption) caption = getMeta(html, 'og:description') || getMeta(html, 'description') || getMeta(html, 'twitter:description');
      // Pinterest pins often point at the original recipe page
      if (source === 'pinterest') {
        const link = (html.match(/"link":"(https?:[^"]+)"/) || [])[1];
        if (link && !/pinterest/.test(link)) {
          try { const inner = await importFromUrl(link.replace(/\\\//g, '/'), fetchText); if (inner.recipe && inner.recipe.ingredients.length) { inner.recipe.source = 'pinterest'; return inner; } } catch (e) {}
        }
      }
    }

    // Social caption: if creator links to a blog recipe, follow it
    if (source !== 'web') {
      const ext = firstExternalLink(caption);
      if (ext) {
        try { const inner = await importFromUrl(ext, fetchText); if (inner.recipe && inner.recipe.ingredients.length) { inner.recipe.source = source; inner.recipe.sourceUrl = url; return inner; } } catch (e) {}
      }
    }

    // Instagram og:description looks like: '123 likes, 4 comments - user on Date: "caption..."'
    caption = caption.replace(/^[\d,.kKmM]+ likes?, [\d,.kKmM]+ comments? - [^:]+:\s*/, '').replace(/^"|"\.?$/g, '');
    const parsed = parseRecipeText(caption, {});
    const recipe = {
      title: (['tiktok', 'instagram', 'facebook', 'x'].includes(source) && parsed.title && parsed.title !== 'Imported recipe') ? parsed.title : (title || parsed.title),
      image, servings: null, ingredients: parsed.ingredients, steps: parsed.steps, notes: '', sourceUrl: url, source, author,
    };
    recipe.title = String(recipe.title).replace(/\s*\|\s*(TikTok|Instagram|YouTube|Facebook|Pinterest).*$/i, '').replace(/^(Reel|Video) by /i, '').replace(/ on (TikTok|Instagram)$/i, '').slice(0, 120);
    return { recipe, caption, video, reason, needsHelp: recipe.ingredients.length === 0 };
  }

  /* ---------- grocery merge ---------- */
  function mergeIntoGrocery(items, ingredients, meta = {}) {
    const list = items.map((x) => ({ ...x }));
    let added = 0;
    for (const ing of ingredients) {
      const key = groceryKey(ing.name, ing.unit);
      const scale = meta.scale || 1;
      const qty = ing.qty != null ? ing.qty * scale : null;
      const existing = list.find((x) => !x.checked && x.key === key);
      if (existing) {
        if (existing.qty != null && qty != null) existing.qty += qty;
        else if (qty != null && existing.qty == null) { existing.qty = qty; }
        if (meta.recipeId && !(existing.from || []).includes(meta.recipeId)) existing.from = [...(existing.from || []), meta.recipeId];
      } else {
        list.push({ id: uid(), key, name: ing.name, unit: ing.unit || '', qty, note: '', category: categorize(ing.name), checked: false, from: meta.recipeId ? [meta.recipeId] : [], added: Date.now() });
        added++;
      }
    }
    return { list, added };
  }

  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  const Core = { facebookData, instagramEmbedData, instagramCode, looksLikeLoginWall, tiktokData, canonicalYouTube, parseIngredient, formatQty, ingredientText, categorize, groceryKey, extractJsonLdRecipes, recipeFromLd, parseRecipeText, detectSource, extractUrl, importFromUrl, mergeIntoGrocery, getMeta, getTitle, uid, CAT_LABEL, CAT_ORDER, SOURCE_LABEL, looksLikeIngredient };
  if (typeof module !== 'undefined' && module.exports) module.exports = Core; else root.Core = Core;
})(typeof window !== 'undefined' ? window : globalThis);
