# Saucebox 🥣

Save recipes from TikTok, Instagram, YouTube, Pinterest, Facebook and any recipe website.
Ingredients go straight onto a grocery list that is sorted by aisle and combines duplicates.

One codebase (`www/`) runs everywhere:

| Platform | How it's built | Output |
|---|---|---|
| Android | Capacitor | `Saucebox.apk` (+ "Share → Saucebox" from any app) |
| iPhone/iPad | Capacitor | `Saucebox-unsigned.ipa` (+ "Share → Saucebox" extension; sign with Sideloadly/AltStore or an Apple dev account) |
| Windows | Electron | `Saucebox-Setup-x.exe` + portable `.exe` |
| macOS | Electron | `.dmg` |
| Linux | Electron | `.AppImage` + `.deb` |

## How importing works
1. **Recipe websites**: reads the page's schema.org Recipe data (almost every food blog has it), with microdata as a fallback.
2. **TikTok**: pulls the caption through TikTok's public oEmbed endpoint and parses the ingredients out of it.
3. **YouTube**: reads the video description.
4. **Instagram / Facebook**: reads the post's preview text (public posts; Instagram sometimes blocks this, so you get a paste box).
5. **Pinterest**: follows the pin to the original recipe page.
6. If a caption only says "recipe on my blog", the app follows that link automatically.
7. **Paste text**: drop in any caption or recipe and the parser pulls out quantities, units and steps.

## What's in the app
- **Recipes**: import from links, captions, screenshots or videos; meal types (breakfast, lunch, dinner, snack, dessert); photos kept on the device; **Ask Chef** for ideas
- **Plan**: day, week and month views; Randomize; add a day/week/month to the list
- **Lists**: shopping list sorted by aisle + **Pantry** (what you have at home is skipped automatically); **Shop online** at H-E-B, Walmart, Target, Kroger (real cart), Instacart and more
- **Settings**: Appearance (light/dark, 9 colors or your own, text size), importing, stores, pantry, AI & Chef, updates, backup

## Accounts, families & Saucebox Plus
Optional. See **docs/SETUP.md** (about 15 minutes with a free Supabase project).
- Sign-in / create-account home screen (with "Use without an account")
- Recipes, grocery list, meal plan and settings sync across devices
- Families: create one, share the 6-character invite code, see each other's shared recipes
- Saucebox Plus subscriptions: App Store / Google Play through RevenueCat, desktop through Stripe
- Server-side rules (Row Level Security) are tested in `supabase/tests`

## AI (free)
Settings → AI. Keys stay on the device.
- **Google Gemini**: recommended. Get a free key at https://aistudio.google.com/apikey. It watches TikTok / Reels / YouTube videos (sound + on-screen text). Leave the model blank and the app picks the newest Flash model.
- **OpenRouter**: free key at https://openrouter.ai/keys; `openrouter/free` routes to free models. Reads captions and screenshots and watches videos frame by frame.
- **Ollama**: free models running on your PC (desktop app).
- **Custom**: any OpenAI-compatible API (Groq, LM Studio…).
- The Claude-hosted web version uses Claude, built in.

**Importing with AI:** recipe sites use their structured data. For social posts, AI reads the caption first, and if there's no recipe in it, downloads the video and watches it. You can also save a video to your phone and pick it under Import → Video, or tap **🎬 Watch the video** in the editor.

**Chef tab:** ask for ideas, recipes around what you have, or a week of meals. It knows your saved recipes, this week's plan and your grocery list. New recipes save with one tap; plans drop straight into the Plan tab (optionally adding everything to the grocery list).

## Meal plan
- **Plan** tab shows Monday–Sunday with Breakfast / Lunch / Dinner slots (pick which meals you plan).
- **🎲 Randomize week** fills the week with recipes you've saved, without repeating any recipe until it runs out and never serving the same meal two days in a row.
- 🔒 lock the meals you want to keep, then hit Randomize again to re-roll the rest. 🎲 on a single slot re-rolls just that one.
- Tag recipes as *Good for* Breakfast/Lunch/Dinner in the editor so Randomize puts oats at breakfast and chili at dinner.
- **Add week to list** puts every planned recipe's ingredients on the grocery list (doubled if a recipe is planned twice).

## Updates
- On launch (at most every 6 hours) the app checks the latest GitHub Release. Settings → Updates has **Check for updates** and an on/off switch.
- **Windows (installer) and Linux (AppImage):** downloads in the background and shows **Restart now**.
- **Android:** shows what's new + a Download button for the new APK, which installs over the old app.
- **iPhone / Mac / portable .exe / .deb:** shows what's new + a download link.
- Publishing a release with tag `vX.Y.Z` sets that version inside every build automatically (`scripts/set-version.js`).

### Android signing (one-time)
Android only installs an update over the old app if both are signed with the same key. Add two repo secrets
(Settings → Secrets and variables → Actions → New repository secret):
- `ANDROID_KEYSTORE_BASE64`: the contents of ANDROID_KEYSTORE_BASE64.txt
- `ANDROID_KEYSTORE_PASSWORD`: the contents of ANDROID_KEYSTORE_PASSWORD.txt
Keep those two files somewhere safe and never commit them. If the key is lost, the next APK needs an uninstall/reinstall.

## Build without a computer (GitHub Actions)
1. Create a repo (e.g. `MacAttack1/saucebox`) and push this folder.
2. Every push to `main` builds all platforms → **Actions** tab → latest run → **Artifacts**.
3. Push a tag to publish a Release with every installer attached:
   ```
   git tag v1.0.0 && git push --tags
   ```

## Build locally
```bash
npm install
npm run desktop            # run the desktop app
npm run dist:win           # Windows installer (dist/)
npm run android:init       # once: creates android/ with the share-to-app intent
npm run android:apk        # android/app/build/outputs/apk/debug/app-debug.apk
npm run ios:init           # on a Mac, then: npx cap open ios
```
Code on the Go: run `npm run android:init` once on a PC (or let CI do it), then open the `android/` folder.

## Project layout
```
www/config.js    your Supabase / payment keys (empty = offline-only app)
www/account.js   sign in, sync, families, Plus
www/stores.js    grocery store list + search links
tests/           app + import tests
supabase/        database schema, billing webhooks, tests
docs/SETUP.md    accounts + payments setup guide
www/ai.js        AI providers (Gemini, OpenRouter, Ollama, Claude) + video frames
www/core.js      import engine + ingredient parser (pure JS, no dependencies)
www/app.js       UI, storage, platform bridges
www/styles.css   design
electron/        desktop shell (fetches pages from the main process)
scripts/patch-ios.js           registers saucebox:// so the share extension can open the app
scripts/add-ios-share-extension.rb  adds the iOS share-sheet target
ios-share-extension/       Swift source for the iOS share sheet
scripts/patch-android.js   adds "Share to Saucebox" to Android's share sheet
assets/          icon + splash (Capacitor Assets & electron-builder)
```
Data is stored on the device. Use **Settings → Copy backup / Restore** to move it between devices.
