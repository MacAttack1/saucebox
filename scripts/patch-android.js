// Adds "Share to Saucebox" to Android's share sheet (TikTok, Instagram, YouTube, Chrome → Share → Saucebox).
// Run once after `npx cap add android`.
const fs = require('fs');
const path = require('path');

const manifestPath = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
let xml = fs.readFileSync(manifestPath, 'utf8');

if (xml.includes('android.intent.action.SEND')) {
  console.log('Share intent already present.');
  process.exit(0);
}

const shareFilter = `
            <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="text/plain" />
            </intent-filter>`;

// Insert right after the launcher intent-filter inside MainActivity
const launcherEnd = xml.indexOf('</intent-filter>', xml.indexOf('android.intent.category.LAUNCHER'));
if (launcherEnd === -1) throw new Error('Could not find the launcher intent-filter in AndroidManifest.xml');
const insertAt = launcherEnd + '</intent-filter>'.length;
xml = xml.slice(0, insertAt) + shareFilter + xml.slice(insertAt);

// singleTop: what RevenueCat / Google Play billing needs (singleTask can cancel purchases that
// need a bank-app check). Shared links still reach the app.
xml = xml.replace(/(<activity[^>]*android:name="\.MainActivity"[^>]*?)android:launchMode="[^"]*"/, '$1');
xml = xml.replace(/(<activity[^>]*android:name="\.MainActivity")/, '$1\n            android:launchMode="singleTop"');

fs.writeFileSync(manifestPath, xml);
console.log('Added share-to-app intent filter to AndroidManifest.xml');
