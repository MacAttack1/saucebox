"""Saucebox app tests (no server needed). Drives the real UI in Chrome with Playwright.
   python3 tests/app_test.py      (CHROME=/path/to/chrome to override)
Covers: add-recipe flow + meal categories + saved screen, photos, plan day/week/month, pantry,
shop online, settings pages + themes, AI import/video/Chef (mocked AI), link import (mocked
desktop app), update check."""
import asyncio, json, os, base64, io
from playwright.async_api import async_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
URL = 'file://' + os.path.join(ROOT, 'www', 'index.html')
CHROME = os.environ.get('CHROME', '/usr/bin/google-chrome')
n = 0
def ok(c, m):
    global n
    if not c: raise AssertionError('FAIL: ' + m)
    n += 1; print('ok -', m)

def jpeg_b64():
    try:
        from PIL import Image
        b = io.BytesIO(); Image.new('RGB', (1200, 800), (200, 90, 40)).save(b, 'JPEG'); return base64.b64encode(b.getvalue()).decode()
    except Exception:  # tiny valid JPEG
        return '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA='

IMG = jpeg_b64()
TIKTOK = '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">' + json.dumps({'__DEFAULT_SCOPE__': {'webapp.video-detail': {'itemInfo': {'itemStruct': {'desc': 'Birria tacos 🔥', 'video': {'playAddr': 'https://v16.tiktokcdn.com/v.mp4', 'cover': 'https://p16.tiktokcdn.com/cover.jpg'}}}}}}) + '</script>'
DESKTOP = """
window.__opened = [];
window.sauceboxNative = { isElectron: true, platform: 'win32', arch: 'x64',
  fetchText: async (u) => u.includes('oembed') ? JSON.stringify({ title: 'Birria tacos 🔥', thumbnail_url: 'https://p16.tiktokcdn.com/cover.jpg' }) : %s,
  request: async (o) => {
    if (o.responseType === 'base64') { (window.__dl = window.__dl || []).push(o.url); return o.url.endsWith('.jpg') ? { status: 200, contentType: 'image/jpeg', base64: %s } : { status: 200, contentType: 'video/mp4', base64: 'AAAAIGZ0eXBpc29t' }; }
    if (o.url.includes('api.github.com')) return { status: 200, text: JSON.stringify({ tag_name: 'v9.9.9', body: 'New stuff', assets: [{ name: 'Saucebox-Setup-9.9.9.exe', browser_download_url: 'https://x/setup.exe' }] }) };
    const r = await fetch(o.url, { method: o.method, headers: o.headers, body: o.body }); return { status: r.status, text: await r.text() };
  },
  openExternal: async (u) => { window.__opened.push(u); },
  updater: { check: async () => ({ supported: false }), install: async () => {}, onEvent: () => {} } };
""" % (json.dumps(TIKTOK), json.dumps(IMG))

AI_RECIPE = {'title': 'Birria tacos', 'meal': 'dinner', 'servings': 4, 'ingredients': ['2 lb chuck roast', '3 guajillo chiles', '12 corn tortillas', '1 tbsp olive oil'], 'steps': ['Braise', 'Fry']}
CHEF = {'message': 'Here is an idea using your pantry.', 'recipes': [{'title': 'Garlic rice bowl', 'meals': ['lunch'], 'ingredients': ['1 cup rice', '2 eggs'], 'steps': ['Cook rice'], 'why': 'Uses your rice'}], 'saved': [], 'plan': []}
prompts = []
async def gemini(route):
    body = route.request.post_data or ''
    if '/models?' in route.request.url:
        return await route.fulfill(status=200, body=json.dumps({'models': [{'name': 'models/gemini-3.8-flash', 'supportedGenerationMethods': ['generateContent']}]}))
    prompts.append(body)
    txt = json.dumps(CHEF) if 'You are Chef' in body else 'OK' if 'just the word OK' in body else json.dumps(AI_RECIPE if 'inline_data' in body else {'title': 'Birria tacos', 'ingredients': [], 'steps': []})
    await route.fulfill(status=200, body=json.dumps({'candidates': [{'content': {'parts': [{'text': txt}]}}]}))

async def page(browser, init=None, errors=None):
    ctx = await browser.new_context(viewport={'width': 390, 'height': 844})
    pg = await ctx.new_page()
    pg.on('pageerror', lambda e: errors.append(str(e)))
    if init: await pg.add_init_script(init)
    await pg.route('https://fonts.googleapis.com/**', lambda r: r.abort())
    await pg.route('https://generativelanguage.googleapis.com/**', gemini)
    await pg.add_init_script("window.open = (u) => { (window.__opened = window.__opened || []).push(u); return null; }")
    await pg.goto(URL); await pg.wait_for_timeout(500)
    return pg

S = lambda expr: f"(() => {{ const s = window.Saucebox.state; return {expr}; }})()"

async def add_text_recipe(pg, text, done=True):
    await pg.click('.import-tab'); await pg.fill('#textInput', text); await pg.click('#importTextBtn'); await pg.wait_for_timeout(400)
    await pg.click('#edSave'); await pg.wait_for_timeout(300)
    if done: await pg.click('#svDone'); await pg.wait_for_timeout(200)

async def main():
    errors = []
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path=CHROME)

        # ---------- add-recipe flow ----------
        pg = await page(b, errors=errors)
        ok(await pg.is_visible('#recipesEmpty') and await pg.locator('#pasteBtn').count() == 0, 'empty state shows; the Paste button is gone')
        await pg.click('.import-tab'); await pg.fill('#textInput', 'Fluffy pancakes\nIngredients:\n2 cups flour\n2 eggs\n1 cup milk\nsalt\nInstructions:\n1. Mix.\n2. Cook.')
        await pg.click('#importTextBtn'); await pg.wait_for_timeout(400)
        ok(await pg.eval_on_selector_all('#edMeals .chip.on', 'e => e.map(x => x.dataset.cat)') == ['breakfast'], 'pancakes are guessed as Breakfast')
        ok('Add 3 ingredients' in await pg.inner_text('#edAddListLbl'), 'salt is unticked; the list toggle counts 3')
        await pg.click('#edMeals [data-cat=snack]')
        await pg.fill('#edTitle', ''); await pg.click('#edSave'); await pg.wait_for_timeout(200)
        ok(await pg.inner_text('#sheetTitle') == 'Review recipe', 'a recipe needs a name before saving')
        await pg.fill('#edTitle', 'Fluffy pancakes'); await pg.click('#edSave'); await pg.wait_for_timeout(300)
        ok('Saved to Breakfast & Snack' in await pg.inner_text('#sheetBody') and '3 ingredients added' in await pg.inner_text('#sheetBody'), 'saved screen confirms the categories and list items')
        await pg.click('#svPick'); await pg.wait_for_timeout(200)
        ok(await pg.inner_text('#sheetTitle') == 'Plan “Fluffy pancakes”', '"Pick a day" opens the planner')
        await pg.click('#dpDays button:nth-child(3)'); await pg.wait_for_timeout(200)
        ok(await pg.evaluate(S("Object.values(s.plan).some(d => d.breakfast)")), 'planned for breakfast on the chosen day')
        await add_text_recipe(pg, 'Chicken curry\nIngredients:\n2 lb chicken thighs\n1 can coconut milk\n2 tbsp curry powder\n1 onion')
        await add_text_recipe(pg, 'Chocolate chip cookies\nIngredients:\n2 cups flour\n1 cup chocolate chips\n1 cup butter')
        cats = await pg.evaluate(S("Object.fromEntries(s.recipes.map(r => [r.title, r.meals]))"))
        ok(cats['Chicken curry'] == ['dinner'] and cats['Chocolate chip cookies'] == ['dessert'], 'curry → Dinner, cookies → Dessert')
        chips = await pg.eval_on_selector_all('#filterChips .chip', 'e => e.map(x => x.textContent.trim())')
        ok(chips[0] == 'All' and any('Dessert' in c for c in chips) and any('Dinner' in c for c in chips), 'Recipes page filters by meal type')
        await pg.click('#filterChips [data-f="cat:dessert"]'); await pg.wait_for_timeout(100)
        ok(await pg.eval_on_selector_all('.rcard .t', 'e => e.map(x => x.textContent)') == ['Chocolate chip cookies'], 'Dessert filter shows only desserts')
        await pg.click('#filterChips [data-f=all]')
        ok(await pg.is_visible('#chefPromo') and await pg.is_visible('.chef-btn'), 'Chef is offered on the Recipes page')

        # ---------- photos ----------
        await pg.click('.rcard:has-text("Chicken curry")'); await pg.wait_for_timeout(200); await pg.click('#editR'); await pg.wait_for_timeout(200)
        open('/tmp/_photo.jpg', 'wb').write(base64.b64decode(IMG))
        await pg.set_input_files('#edPhotoFile', '/tmp/_photo.jpg'); await pg.wait_for_timeout(600)
        ok(await pg.locator('#edPhotoBox img').count() == 1, 'you can add a photo to a recipe')
        await pg.click('#edSave'); await pg.wait_for_timeout(200)
        ok(await pg.evaluate(S("s.recipes.find(r => r.title === 'Chicken curry').image.startsWith('data:image/jpeg')")), 'the photo is stored with the recipe (works offline)')
        ok(await pg.locator('.rcard:has-text("Chicken curry") img').count() == 1, 'recipe card shows the photo')

        # ---------- pantry ----------
        await pg.click('.tab[data-go=grocery]'); await pg.click('[data-ls=pantry]'); await pg.wait_for_timeout(100)
        await pg.click('#pantryStartersBtn'); await pg.wait_for_timeout(100); await pg.click('#stAdd'); await pg.wait_for_timeout(200)
        ok(await pg.evaluate(S("s.pantry.length")) == 20, 'common staples stock the pantry')
        await pg.fill('#addPantryInput', 'coconut milk, curry powder'); await pg.click('#addPantryForm button'); await pg.wait_for_timeout(100)
        ok(await pg.evaluate(S("s.pantry.some(p => p.name === 'curry powder')")), 'you can add several pantry items at once')
        await pg.click('.tab[data-go=recipes]'); await pg.click('.rcard:has-text("Chicken curry")'); await pg.wait_for_timeout(200)
        ok('You have 2 ingredients in your pantry' in await pg.inner_text('#sheetBody') and await pg.locator('#sheetBody .have').count() == 2, 'recipe page marks what you already have')
        ok('Add 2 items' in await pg.inner_text('#addSel'), 'pantry items start unticked')
        await pg.click('#sheetClose')
        before = await pg.evaluate(S("s.grocery.length"))
        await add_text_recipe(pg, 'Fried rice\nIngredients:\n2 cups rice\n2 eggs\n1 cup peas\n2 tbsp soy sauce', done=False)
        ok('already in your pantry' in await pg.inner_text('#sheetBody'), 'saved screen says what was skipped because you have it')
        await pg.click('#svDone')
        names = await pg.evaluate(S("s.grocery.map(g => g.name)"))
        ok('peas' in names and 'rice' not in names and 'soy sauce' not in names, 'only missing ingredients went on the list')
        # checked items → pantry when cleared
        await pg.click('.tab[data-go=grocery]'); await pg.click('[data-ls=shop]'); await pg.wait_for_timeout(100)
        await pg.click('#groceryList .gitem:has-text("peas") .check'); await pg.click('#clearCheckedBtn'); await pg.wait_for_timeout(200)
        ok(await pg.evaluate(S("s.pantry.some(p => p.name === 'peas')")), 'cleared groceries restock the pantry')
        await pg.click('[data-ls=pantry]'); await pg.click('#pantryList .pitem:has-text("peas") [data-restock]'); await pg.wait_for_timeout(100)
        ok(await pg.evaluate(S("s.grocery.some(g => g.name === 'peas')")), '"+ List" puts a pantry item back on the shopping list')

        # ---------- shop online ----------
        await pg.click('[data-ls=shop]'); await pg.click('#shopOnlineBtn'); await pg.wait_for_timeout(200)
        ok(await pg.locator('[data-sp=heb]').count() == 1 and await pg.locator('[data-sp=walmart]').count() == 1 and await pg.locator('[data-sp=instacart]').count() == 0, 'store picker lists H-E-B, Walmart… (Instacart hidden until set up)')
        await pg.click('[data-sp=heb]'); await pg.wait_for_timeout(200)
        ok('doesn’t let other apps fill your cart' in await pg.inner_text('#sheetBody'), 'H-E-B explains it opens items one at a time')
        await pg.click('[data-find]'); await pg.wait_for_timeout(100)
        opened = await pg.evaluate('window.__opened')
        ok(opened and opened[-1].startswith('https://www.heb.com/search?q='), 'Find opens the item in H-E-B search: ' + opened[-1])
        ok(await pg.evaluate(S("s.settings.store")) == 'heb', 'your store is remembered')
        await pg.click('#sheetClose')
        await pg.click('#tabSettings'); await pg.click('[data-page=stores]'); await pg.wait_for_timeout(200)
        await pg.fill('#csName', 'Publix'); await pg.fill('#csUrl', 'https://www.publix.com/search?searchTerm=milk'); await pg.click('#csAdd'); await pg.wait_for_timeout(100)
        ok('Put %s' in await pg.inner_text('#toast'), 'custom stores need %s in the address')
        await pg.fill('#csUrl', 'https://www.publix.com/search?searchTerm=%s'); await pg.click('#csAdd'); await pg.wait_for_timeout(100)
        ok(await pg.locator('.store-pick.on:has-text("Publix")').count() == 1, 'a custom store can be added and becomes your store')

        # ---------- plan views ----------
        await pg.click('.tab[data-go=plan]'); await pg.click('[data-pv=week]'); await pg.wait_for_timeout(100)
        ok(await pg.locator('.plan-foot #clearWeekBtn').count() == 1, 'Clear is at the bottom of the plan')
        await pg.click('#mealChips [data-pm=breakfast]') if 'on' not in (await pg.get_attribute('#mealChips [data-pm=breakfast]', 'class')) else None
        await pg.click('#randomizeBtn'); await pg.wait_for_timeout(200)
        wk = await pg.evaluate("""(() => { const s = window.Saucebox.state; return Object.values(s.plan).map(d => d.breakfast && s.recipes.find(r => r.id === d.breakfast.id).meals) })()""")
        ok(all(m is None or 'breakfast' in m for m in wk), 'Randomize puts breakfast recipes in breakfast slots')
        await pg.click('[data-pv=month]'); await pg.wait_for_timeout(100)
        ok(await pg.locator('.mcell').count() >= 28 and 'Randomize month' in await pg.inner_text('#randomizeBtn'), 'Month view shows the calendar')
        await pg.click('#randomizeBtn'); await pg.wait_for_timeout(300)
        filled = await pg.locator('.mcell.has').count()
        ok(filled >= 28, f'Randomize month fills every day ({filled})')
        await pg.click('.mcell.today'); await pg.wait_for_timeout(100)
        ok(await pg.inner_text('#weekLabel') == 'Today' and 'Randomize day' in await pg.inner_text('#randomizeBtn'), 'tapping a day opens Day view')
        await pg.click('#weekNext'); ok(await pg.inner_text('#weekLabel') == 'Tomorrow', 'Day view steps one day')
        await pg.click('#weekToday'); ok(await pg.inner_text('#weekLabel') == 'Today', 'tapping the date jumps back to today')
        await pg.click('[data-pv=month]'); await pg.click('#clearWeekBtn'); await pg.click('#dialogYes'); await pg.wait_for_timeout(200)
        ok(await pg.locator('.mcell.has').count() == 0, 'Clear this month empties the month')

        # ---------- settings + appearance ----------
        await pg.click('#tabSettings'); await pg.wait_for_timeout(100)
        rows = await pg.eval_on_selector_all('#settingsList .srow:not([hidden]) b', 'e => e.map(x => x.textContent)')
        ok(rows == ['Appearance', 'Importing recipes', 'Grocery stores', 'Pantry', 'AI & Chef', 'Backup & data', 'About'], 'settings are grouped into clear pages')
        await pg.click('[data-page=appearance]'); await pg.click('[data-mode=dark]'); await pg.click('[data-theme=blueberry]'); await pg.click('[data-size=l]')
        attrs = await pg.evaluate("[document.documentElement.dataset.mode, document.documentElement.dataset.size, getComputedStyle(document.documentElement).getPropertyValue('--link').trim()]")
        ok(attrs[0] == 'dark' and attrs[1] == 'l', 'dark mode and larger text apply')
        contrast = await pg.evaluate("""(() => { const L = h => { const c = h.match(/\\w\\w/g).map(x => parseInt(x, 16) / 255).map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * c[0] + .7152 * c[1] + .0722 * c[2]; };
          const a = L(getComputedStyle(document.documentElement).getPropertyValue('--link').trim().slice(1)), b = L('221C17'); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05); })()""")
        ok(contrast >= 4.5, f'links stay readable on dark backgrounds (contrast {contrast:.1f}:1)')
        await pg.click('[data-back]'); await pg.reload(); await pg.wait_for_timeout(400)
        ok(await pg.evaluate("document.documentElement.dataset.mode") == 'dark', 'appearance is remembered after restart')
        await pg.click('#tabSettings'); await pg.click('[data-page=appearance]'); await pg.click('[data-mode=system]'); await pg.click('[data-size=m]'); await pg.click('[data-theme=tomato]')
        ok(await pg.evaluate(S("s.recipes.length")) == 4, 'all data survives a restart (stored in IndexedDB)')
        await pg.close()

        # ---------- AI: link import with photo + video, Chef with pantry ----------
        pg = await page(b, init=DESKTOP + "localStorage.setItem('saucebox.ai', JSON.stringify({provider:'gemini', geminiKey:'k', watchVideos:true})); localStorage.setItem('saucebox.update', JSON.stringify({auto:false}));", errors=errors)
        await pg.click('.import-tab'); await pg.fill('#urlInput', 'https://www.tiktok.com/@chef/video/1'); await pg.click('#importUrlBtn'); await pg.wait_for_timeout(1800)
        ok(await pg.eval_on_selector_all('#edIngs input[type=text]', 'e => e.length') == 4, 'TikTok with no recipe in the caption → AI watched the video')
        ok(await pg.locator('#edPhotoBox img[src^="data:image/jpeg"]').count() == 1, 'the TikTok cover photo was downloaded and kept')
        ok(await pg.eval_on_selector_all('#edMeals .chip.on', 'e => e.map(x => x.dataset.cat)') == ['dinner'], 'AI sets the meal type')
        await pg.click('#edSave'); await pg.wait_for_timeout(300); await pg.click('#svDone')
        await pg.evaluate("window.Saucebox.state.pantry.push({ id: 'p1', name: 'rice', key: 'rice' })")
        await pg.click('#chefPromo'); await pg.wait_for_timeout(200)
        ok(await pg.is_visible('#view-chef') and 'active' in await pg.get_attribute('.tab[data-go=recipes]', 'class'), 'Chef opens from Recipes (Recipes tab stays highlighted)')
        await pg.click('[data-sugg]'); await pg.wait_for_timeout(800)
        ok(any('Already in their pantry at home: rice' in x for x in prompts), 'Chef knows what is in your pantry')
        ok('Garlic rice bowl' in await pg.inner_text('#chefLog'), 'Chef suggests a recipe')
        await pg.click('[data-chef-view]'); await pg.wait_for_timeout(300)
        ok(await pg.eval_on_selector_all('#edMeals .chip.on', 'e => e.map(x => x.dataset.cat)') == ['lunch'], 'Chef recipes open with their meal type')
        await pg.click('#sheetClose'); await pg.click('.back-link[data-go=recipes]')
        ok(await pg.is_visible('#view-recipes'), '‹ Recipes goes back')
        # update check (desktop)
        await pg.click('#tabSettings'); await pg.click('[data-page=updates]'); await pg.click('#checkUpdBtn'); await pg.wait_for_timeout(400)
        ok('9.9.9' in await pg.inner_text('#sheetBody'), 'update check finds the new version')
        await pg.close()

        ok(not errors, 'no JavaScript errors' + (': ' + ' | '.join(errors) if errors else ''))
        await b.close()
    print(f'\nALL {n} APP CHECKS PASSED')

asyncio.run(main())
