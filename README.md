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

## Meal plan
- **Plan** tab shows Monday–Sunday with Breakfast / Lunch / Dinner slots (pick which meals you plan).
- **🎲 Randomize week** fills the week with recipes you've saved, without repeating any recipe until it runs out and never serving the same meal two days in a row.
- 🔒 lock the meals you want to keep, then hit Randomize again to re-roll the rest. 🎲 on a single slot re-rolls just that one.
- Tag recipes as *Good for* Breakfast/Lunch/Dinner in the editor so Randomize puts oats at breakfast and chili at dinner.
- **Add week to list** puts every planned recipe's ingredients on the grocery list (doubled if a recipe is planned twice).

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
