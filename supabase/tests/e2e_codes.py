"""Email-code flows (run with: ./e2e.sh --confirm, which runs this file too)."""
import asyncio, os
from playwright.async_api import async_playwright
URL = 'http://127.0.0.1:54321/index.html'
async def main():
    n = 0
    def ok(c, m):
        nonlocal n
        if not c: raise AssertionError('FAIL: ' + m)
        n += 1; print('ok -', m)
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'))
        pg = await (await b.new_context(viewport={'width': 390, 'height': 844})).new_page()
        errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.route('https://fonts.googleapis.com/**', lambda r: r.abort())
        await pg.goto(URL); await pg.wait_for_timeout(300)
        await pg.click('[data-mode=signup]')
        await pg.fill('#authName', 'Dana'); await pg.fill('#authEmail', 'dana@test.com'); await pg.fill('#authPw', 'short')
        await pg.click('#authForm button[type=submit]'); await pg.wait_for_timeout(300)
        ok('at least 8' in await pg.inner_text('#authForm'), 'short passwords are rejected before sending')
        await pg.fill('#authName', 'Dana'); await pg.fill('#authEmail', 'dana@test.com'); await pg.fill('#authPw', 'longenough1')
        await pg.click('#authForm button[type=submit]'); await pg.wait_for_timeout(1000)
        ok(await pg.is_visible('#authCode') and 'dana@test.com' in await pg.inner_text('#authForm'), 'sign-up asks for the emailed code')
        await pg.fill('#authCode', '999999'); await pg.click('#authForm button[type=submit]'); await pg.wait_for_timeout(800)
        ok('expired or is wrong' in await pg.inner_text('#authForm'), 'a wrong code shows a clear message')
        await pg.fill('#authCode', '123456'); await pg.click('#authForm button[type=submit]'); await pg.wait_for_timeout(2000)
        ok(await pg.is_hidden('#authForm') and await pg.is_visible('.tabbar'), 'the right code confirms the email and signs in')
        # forgot password
        await pg.click('#tabSettings'); await pg.wait_for_timeout(150); await pg.click('#acctOpen'); await pg.wait_for_timeout(500); await pg.click('#acctSignOut'); await pg.wait_for_timeout(1200)
        await pg.click('[data-mode=forgot]'); await pg.fill('#authEmail', 'dana@test.com'); await pg.click('#authForm button[type=submit]'); await pg.wait_for_timeout(800)
        ok(await pg.is_visible('#authNewPw'), 'forgot password sends a code and asks for a new password')
        await pg.fill('#authCode', '123456'); await pg.fill('#authNewPw', 'brandnewpass'); await pg.click('#authForm button[type=submit]'); await pg.wait_for_timeout(2000)
        ok(await pg.is_hidden('#authForm'), 'reset code + new password signs you in')
        await pg.click('#tabSettings'); await pg.wait_for_timeout(150); await pg.click('#acctOpen'); await pg.wait_for_timeout(500); await pg.click('#acctSignOut'); await pg.wait_for_timeout(1200)
        await pg.fill('#authEmail', 'dana@test.com'); await pg.fill('#authPw', 'brandnewpass'); await pg.click('#authForm button[type=submit]'); await pg.wait_for_timeout(1800)
        ok(await pg.is_hidden('#authForm'), 'the new password works')
        ok(not errs, 'no JavaScript errors')
        await b.close()
    print(f'\nALL {n} EMAIL-CODE CHECKS PASSED')
asyncio.run(main())
