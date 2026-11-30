"""End-to-end test: the real app UI + fake_supabase.py (real Postgres + RLS underneath).
Covers guest → sign up, families, sharing, read-only family recipes, family limit/paywall,
second device sync, leaving, deleting, sign out and account deletion."""
import asyncio, json, subprocess, sys, os
from playwright.async_api import async_playwright

URL = 'http://127.0.0.1:54321/index.html'
PSQL = ['psql', '-h', '/tmp/pg', '-p', '5433', '-U', 'postgres', '-d', 'saucebox_test', '-At', '-c']
CHROME = os.environ.get('CHROME', '/usr/bin/google-chrome')
passed = 0

def db(sql):
    return subprocess.run(PSQL + [sql], capture_output=True, text=True, check=True).stdout.strip()

def ok(cond, msg):
    global passed
    if not cond:
        raise AssertionError('FAIL: ' + msg)
    passed += 1
    print('ok -', msg)

async def new_device(browser, errors):
    ctx = await browser.new_context(viewport={'width': 390, 'height': 844})
    pg = await ctx.new_page()
    pg.on('pageerror', lambda e: errors.append(str(e)))
    await pg.route('https://fonts.googleapis.com/**', lambda r: r.abort())
    await pg.add_init_script("window.open = (u) => { (window.__opened = window.__opened || []).push(u); return null; }")
    await pg.goto(URL)
    await pg.wait_for_timeout(300)
    return pg

async def sign_up(pg, name, email, pw='correct horse'):
    await pg.click('[data-mode=signup]')
    await pg.fill('#authName', name); await pg.fill('#authEmail', email); await pg.fill('#authPw', pw)
    await pg.click('#authForm button[type=submit]')
    await pg.wait_for_timeout(1500)

async def add_recipe(pg, text):
    await pg.click('.import-tab'); await pg.fill('#textInput', text); await pg.click('#importTextBtn')
    await pg.wait_for_timeout(300); await pg.click('#edSave'); await pg.wait_for_timeout(300); await pg.click('#svDone'); await pg.wait_for_timeout(200)

async def open_account(pg):
    await pg.click('#tabSettings'); await pg.wait_for_timeout(150); await pg.click('#acctOpen'); await pg.wait_for_timeout(600)

ST = lambda e: f"(() => {{ const s = window.Saucebox.state; return {e}; }})()"

async def resync(pg):
    await pg.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    await pg.wait_for_timeout(2500)

async def titles(pg):
    return await pg.evaluate(ST("s.recipes.map(r => r.title).sort()"))

async def main():
    errors = []
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path=CHROME)

        # ---------- Alice: starts as a guest, then signs up ----------
        a = await new_device(browser, errors)
        ok(await a.is_visible('#authForm') and await a.is_hidden('.tabbar'), 'sign-in screen is the home screen when signed out')
        await a.click('#authGuest'); await a.wait_for_timeout(200)
        ok(await a.is_visible('#view-recipes') and await a.is_visible('.tabbar'), '"Use without an account" opens the app')
        await add_recipe(a, 'Guest pasta\nIngredients:\n8 oz spaghetti\n2 tbsp butter')
        await open_account(a)
        ok(await a.is_visible('#authForm'), 'Settings → "Sign in or create an account" leads to sign in')
        await sign_up(a, 'Alice', 'alice@test.com')
        ok(await a.is_hidden('#authForm') and await a.inner_text('#tabSettingsIco') == 'A', 'sign up signs you in (Settings tab shows your initial)')
        await a.wait_for_timeout(1500)
        ok(db("select data->>'title' from recipes") == 'Guest pasta', 'recipes made as a guest upload to the new account')
        ok(json.loads(db("select grocery::text from user_data"))[0]['name'] in ('spaghetti', 'butter'), 'grocery list syncs to the account')

        # ---------- Alice creates a family ----------
        await open_account(a)
        await a.fill('#famName', 'The Smiths'); await a.click('#famCreate'); await a.wait_for_timeout(1500)
        code = (await a.inner_text('.invite .code')).strip()
        ok(len(code) == 6 and 'The Smiths' in await a.inner_text('.fam-head'), f'family created with invite code {code}')
        await a.click('#sheetClose')

        # Alice adds a recipe and shares it from the editor
        await a.click('.import-tab'); await a.fill('#textInput', 'Grandma lasagna\nIngredients:\n1 lb ground beef\n12 lasagna noodles'); await a.click('#importTextBtn'); await a.wait_for_timeout(300)
        await a.click('details.more summary')
        ok(await a.locator('#edShare').count() == 1, 'editor offers "Share with family"')
        await a.click('label:has(#edShare) i'); ok(await a.is_checked('#edShare'), 'share switch turns on')
        await a.click('#edSave'); await a.wait_for_timeout(300); await a.click('#svDone'); await a.wait_for_timeout(1800)
        ok(db("select count(*) from recipes where family_id is not null") == '1', 'shared recipe is stored with the family')

        # ---------- Bob joins with the code ----------
        b = await new_device(browser, errors)
        await sign_up(b, 'Bob', 'bob@test.com')
        await open_account(b)
        await b.fill('#famCode', code.lower()); await b.click('#famJoin'); await b.wait_for_timeout(2500)
        ok('2 of 2' in await b.inner_text('.fam-head'), 'Bob joins with the invite code (lowercase works)')
        await b.click('#sheetClose'); await b.wait_for_timeout(500)
        ok(await titles(b) == ['Grandma lasagna'], 'Bob sees the shared recipe but not Alice\'s private one')
        await b.click('.tab[data-go=recipes]')
        ok('From Alice' in await b.inner_text('#recipeGrid'), 'family recipes show who shared them')
        await b.click('.rcard'); await b.wait_for_timeout(300)
        ok(await b.is_hidden('#editR') and await b.is_visible('#copyR'), 'family recipes are read-only with "Save a copy"')
        await b.click('#copyR'); await b.wait_for_timeout(2000); await b.click('#sheetClose')
        ok(db("select count(*) from recipes r join profiles p on p.id = r.owner_id where p.display_name = 'Bob'") == '1', 'Bob\'s copy is saved to his own account')

        # ---------- Carol can't join a full free family ----------
        c = await new_device(browser, errors)
        await sign_up(c, 'Carol', 'carol@test.com')
        await open_account(c)
        await c.fill('#famCode', code); await c.click('#famJoin'); await c.wait_for_timeout(1500)
        ok(await c.inner_text('#sheetTitle') == 'Saucebox Plus' and 'family is full' in await c.inner_text('#sheetBody'), 'joining a full family opens the Plus screen')
        ok('coming soon' in await c.inner_text('#sheetBody'), 'with payments not configured, Plus says "coming soon"')
        # the billing webhook upgrades Alice → Carol can join
        db("update profiles set plan = 'plus', plan_source = 'stripe', plan_expires_at = now() + interval '30 days' where display_name = 'Alice'")
        await c.click('#sheetClose'); await open_account(c)
        await c.fill('#famCode', code); await c.click('#famJoin'); await c.wait_for_timeout(2000)
        ok('3 of 10' in await c.inner_text('.fam-head'), 'after Alice upgrades to Plus, the family holds 10 and Carol joins')
        await c.click('#sheetClose')

        # ---------- Alice on a second device ----------
        a2 = await new_device(browser, errors)
        await a2.fill('#authEmail', 'alice@test.com'); await a2.fill('#authPw', 'wrong password'); await a2.click('#authForm button[type=submit]'); await a2.wait_for_timeout(800)
        ok('Wrong email or password' in await a2.inner_text('#authForm'), 'wrong password shows a clear message')
        await a2.fill('#authPw', 'correct horse'); await a2.click('#authForm button[type=submit]'); await a2.wait_for_timeout(2500)
        ok(await titles(a2) == ['Grandma lasagna', 'Guest pasta'], 'signing in on another device brings all your recipes')
        ok(await a2.evaluate(ST("s.grocery.length")) >= 4, 'grocery list follows you to the new device')
        await open_account(a2)
        ok('Plus' in await a2.inner_text('.plan-badge'), 'Plus badge shows for Alice')
        await a2.click('#sheetClose')

        # ---------- pantry syncs between devices ----------
        await a.click('.tab[data-go=grocery]'); await a.click('[data-ls=pantry]'); await a.fill('#addPantryInput', 'olive oil, rice'); await a.click('#addPantryForm button'); await a.wait_for_timeout(2500)
        ok('olive oil' in db("select pantry::text from user_data u join profiles p on p.id = u.user_id where p.display_name = 'Alice'"), 'pantry is saved to the account')
        await resync(a2)
        ok(await a2.evaluate(ST("s.pantry.map(p => p.name).sort().join(',')")) == 'olive oil,rice', 'pantry shows up on the other device')

        # ---------- Kroger: connect, pick a store, fill the cart ----------
        await a2.click('.tab[data-go=grocery]'); await a2.click('[data-ls=shop]'); await a2.click('#shopOnlineBtn'); await a2.wait_for_timeout(300)
        ok(await a2.locator('[data-sp=instacart]').count() == 1, 'Instacart appears once the server function is set up')
        await a2.click('[data-sp=kroger]'); await a2.wait_for_timeout(800)
        await a2.click('#kConnect'); await a2.wait_for_timeout(500)
        ok(any('api.kroger.com' in u for u in await a2.evaluate('window.__opened || []')), 'Connect Kroger opens the Kroger sign-in page')
        await a2.evaluate("document.dispatchEvent(new Event('visibilitychange'))"); await a2.wait_for_timeout(800)
        await a2.fill('#kZip', '75201'); await a2.click('#kFind'); await a2.wait_for_timeout(500)
        await a2.click('[data-loc]'); await a2.wait_for_timeout(800)
        ok('Kroger Main St' in await a2.inner_text('#krogerBox'), 'nearby Kroger store is chosen by ZIP')
        await a2.click('#kMode [data-m=DELIVERY]'); await a2.click('#kAdd'); await a2.wait_for_timeout(1200)
        ok('Added' in await a2.inner_text('#krogerBox') and await a2.locator('#kOpen').count() == 1, 'list goes into the Kroger cart')
        ok(await a2.evaluate(ST("s.grocery.filter(g => !g.checked).length")) == 0, 'items sent to the cart are checked off')
        await a2.click('#sheetClose')
        await a2.evaluate(ST("(s.grocery.forEach(g => g.checked = false), true)"))

        # ---------- Instacart: one link for the whole list ----------
        await a2.click('#shopOnlineBtn'); await a2.wait_for_timeout(300); await a2.click('#shopChange'); await a2.wait_for_timeout(200)
        await a2.click('[data-sp=instacart]'); await a2.wait_for_timeout(300); await a2.click('#icGo'); await a2.wait_for_timeout(800)
        ok(any('instacart.com/store/shopping_lists' in u for u in await a2.evaluate('window.__opened || []')), 'Instacart opens with the whole list')
        await a2.click('#sheetClose')

        # Alice deletes the private recipe on device 2 → gone on device 1
        await a2.click('.tab[data-go=recipes]')
        cards = await a2.query_selector_all('.rcard')
        for cd in cards:
            if 'Guest pasta' in await cd.inner_text(): await cd.click(); break
        await a2.wait_for_timeout(300); await a2.click('#editR'); await a2.wait_for_timeout(200); await a2.click('#edDelete'); await a2.wait_for_timeout(200); await a2.click('#dialogYes'); await a2.wait_for_timeout(2000)
        await resync(a)
        ok(await titles(a) == ['Grandma lasagna'], 'a recipe deleted on one device disappears on the other')

        # ---------- Bob leaves; his view of family recipes goes away ----------
        await open_account(b); await b.click('#famLeave'); await b.wait_for_timeout(200); await b.click('#dialogYes'); await b.wait_for_timeout(2500)
        await b.click('#sheetClose')
        ok(await titles(b) == ['Grandma lasagna'] and await b.evaluate(ST("s.recipes[0].familyId")) is None, 'after leaving, Bob keeps only his own copy')

        # ---------- token refresh ----------
        await b.evaluate("const s = JSON.parse(localStorage['saucebox.session']); s.expires_at = 1; localStorage['saucebox.session'] = JSON.stringify(s)")
        await b.reload(); await b.wait_for_timeout(2500)
        ok(await b.is_hidden('#authForm') and await b.inner_text('#syncBadge') == '☁︎ Synced', 'expired sessions refresh silently')

        # ---------- Carol deletes her account ----------
        await open_account(c); await c.click('#acctDelete'); await c.wait_for_timeout(200)
        ok(await c.is_disabled('#delGo'), 'delete needs typing DELETE')
        await c.fill('#delConfirm', 'delete'); await c.click('#delGo'); await c.wait_for_timeout(2000)
        ok(db("select count(*) from auth.users where email = 'carol@test.com'") == '0' and await c.is_visible('#authForm'), 'account deletion removes the account and returns to sign in')

        # ---------- sign out clears the device ----------
        await open_account(a2); await a2.click('#acctSignOut'); await a2.wait_for_timeout(1500)
        ok(await a2.is_visible('#authForm') and await a2.evaluate(ST("s.recipes.length")) == 0, 'signing out shows sign-in and clears account data from the device')
        ok(db("select count(*) from recipes r join profiles p on p.id = r.owner_id where p.display_name = 'Alice'") == '1', 'signing out never deletes cloud data')

        ok(not errors, 'no JavaScript errors' + (': ' + '; '.join(errors) if errors else ''))
        await browser.close()
    print(f'\nALL {passed} END-TO-END CHECKS PASSED')

asyncio.run(main())
