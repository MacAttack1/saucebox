// Facebook / Instagram import tests with pages shaped like the real ones (node tests/import_social.test.js)
const C = require('../www/core.js');
const assert = require('assert/strict');
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; console.log('ok -', m); };
const LOGIN = '<html><head><title>Log into Facebook</title><meta property="og:description" content="Log into Facebook to start sharing and connecting with your friends, family, and people you know."></head><body><form id="login_form" action="/login/?next=x"></form></body></html>';
const CAPTION = 'Crispy honey garlic chicken 🍯\nIngredients:\n2 lb chicken thighs\n1/3 cup honey\n4 cloves garlic\n3 tbsp soy sauce\nBake 25 min at 425°F';
const j = (s) => JSON.stringify(s).slice(1, -1); // as Facebook escapes strings inside its page data
const EMBED_JSON = `<html><script>{"video":{"id":"1","browser_native_sd_url":"${j('https://video.xx.fbcdn.net/v/t42/abc_n.mp4?_nc_cat=1&oh=00_A&oe=6')}","creation_story":{"message":{"delight_ranges":[],"image_ranges":[],"ranges":[{"entity":{"__typename":"Hashtag"},"offset":0}],"text":"${j(CAPTION)}"}}}}</script></html>`;
const EMBED_MARKUP = `<html><title>Facebook</title><div data-testid="post_message" class="x"><p>Lemon pasta<br>Ingredients:<br>8 oz spaghetti<br>1 lemon<br>1/2 cup parmesan</p></div></html>`;
const PUBLIC_REEL = `<html><head><meta property="og:title" content="Reel by Chef Ana | Facebook"><meta property="og:description" content="${CAPTION.replace(/\n/g, '&#10;')}"><meta property="og:url" content="https://www.facebook.com/reel/987"></head></html>`;

(async () => {
  // 1. public reel page with the caption in its preview tags
  let calls = [];
  let r = await C.importFromUrl('https://www.facebook.com/reel/987', async (u) => { calls.push(u); return u.includes('plugins/video.php') ? EMBED_JSON : PUBLIC_REEL; });
  ok(r.recipe.ingredients.length === 4, 'public reel: ingredients from the caption (' + r.recipe.ingredients.map((i) => i.name).join(', ') + ')');
  ok(r.video && /fbcdn\.net/.test(r.video.url) && !r.video.url.includes('\\'), 'public reel: video address found via the embed and unescaped');
  ok(calls[1] && calls[1].includes(encodeURIComponent('https://www.facebook.com/reel/987')), 'embed lookup uses the canonical reel address');

  // 2. reel page is a login wall → embed page has the data
  r = await C.importFromUrl('https://www.facebook.com/share/r/1AbCdE/', async (u) => (u.includes('plugins/video.php') ? EMBED_JSON : LOGIN));
  ok(r.recipe.ingredients.length === 4 && r.caption.startsWith('Crispy honey'), 'login wall: caption recovered from the public embed');
  ok(!/log into facebook/i.test(r.caption), 'Facebook "Log into Facebook" boilerplate is never used as a caption');
  ok(r.video && r.video.url.startsWith('https://video.xx.fbcdn.net/'), 'login wall: video address from the embed');
  ok(r.recipe.title === 'Crispy honey garlic chicken', 'title comes from the caption\'s first line (emoji removed)');

  // 3. embed shows the post text in its markup
  r = await C.importFromUrl('https://fb.watch/abc123/', async (u) => (u.includes('plugins') ? EMBED_MARKUP : LOGIN));
  ok(r.recipe.ingredients.map((i) => i.name).join('|') === 'spaghetti|lemon|parmesan', 'embed markup: ingredients read from the post text');

  // 4. nothing readable → clear reason
  r = await C.importFromUrl('https://www.facebook.com/reel/555', async () => LOGIN);
  ok(r.needsHelp && r.reason === 'facebook_login', 'fully hidden reel reports "facebook_login"');
  r = await C.importFromUrl('https://www.facebook.com/reel/556', async (u) => { if (u.includes('plugins')) throw new Error('HTTP 404'); return LOGIN; });
  ok(r.needsHelp && r.reason === 'facebook_login', 'embed failing doesn\'t crash the import');

  // 4b. share link → login page whose ?next= holds the real reel address
  calls = [];
  const LOGIN_NEXT = LOGIN.replace('/login/?next=x', '/login/?next=https%3A%2F%2Fwww.facebook.com%2Freel%2F1234567890%2F');
  r = await C.importFromUrl('https://www.facebook.com/share/r/1Xyz/', async (u) => { calls.push(u); return u.includes('plugins') ? EMBED_JSON : LOGIN_NEXT; });
  ok(calls[1].includes(encodeURIComponent('https://www.facebook.com/reel/1234567890/')) && r.recipe.ingredients.length === 4, 'share link: real reel address taken from the login page, embed then works');

  // 5. Instagram: public embed caption
  const IG_EMBED = `<div class="Caption"><a class="CaptionUsername" href="#">chef.ana</a><br>Garlic noodles<br>Ingredients:<br>8 oz noodles<br>4 tbsp butter<br>6 cloves garlic<div class="CaptionComments"></div></div><script>{"video_url":"${j('https://scontent.cdninstagram.com/v/x.mp4?a=1')}"}</script>`;
  calls = [];
  r = await C.importFromUrl('https://www.instagram.com/reel/C1a2B3c4/?igsh=xyz', async (u) => { calls.push(u); return u.includes('/embed/captioned/') ? IG_EMBED : LOGIN; });
  ok(calls[0] === 'https://www.instagram.com/p/C1a2B3c4/embed/captioned/', 'Instagram uses the public embed page');
  ok(r.recipe.ingredients.length === 3 && !r.caption.includes('chef.ana'), 'Instagram: caption without the username, 3 ingredients');
  ok(r.video && r.video.url.includes('cdninstagram.com'), 'Instagram: video address from the embed');
  r = await C.importFromUrl('https://www.instagram.com/p/ZZZ999/', async () => LOGIN);
  ok(r.needsHelp && r.reason === 'instagram_login', 'hidden Instagram post reports "instagram_login"');

  // 6. other sources unaffected
  r = await C.importFromUrl('https://site.com/chili', async () => '<script type="application/ld+json">{"@type":"Recipe","name":"Chili","recipeIngredient":["1 lb beef","1 onion"]}</script>');
  ok(r.structured && r.recipe.ingredients.length === 2, 'recipe websites still import');
  console.log(`\nALL ${n} SOCIAL IMPORT CHECKS PASSED`);
})().catch((e) => { console.error(e.message); process.exit(1); });
