// Sets the app version everywhere from a release tag:  node scripts/set-version.js v1.3.0
// Updates package.json, www/app.js (shown in Settings + used by the update check)
// and, if they exist, the Android and iOS projects.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const raw = (process.argv[2] || '').trim();
const m = raw.match(/^[vV]?(\d+)\.(\d+)\.(\d+)/);
if (!m) { console.log(`"${raw}" isn't a version tag like v1.3.0. Leaving versions alone.`); process.exit(0); }
const version = `${m[1]}.${m[2]}.${m[3]}`;
const code = (+m[1]) * 10000 + (+m[2]) * 100 + (+m[3]); // 1.3.0 -> 10300 (must keep going up)

const pkgPath = path.join(root, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.version = version;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

const appPath = path.join(root, 'www', 'app.js');
fs.writeFileSync(appPath, fs.readFileSync(appPath, 'utf8').replace(/const VERSION = '[^']*'/, `const VERSION = '${version}'`));
if (!fs.readFileSync(appPath, 'utf8').includes(`const VERSION = '${version}'`)) { console.error('Could not set the version in www/app.js'); process.exit(1); }

const gradle = path.join(root, 'android', 'app', 'build.gradle');
if (fs.existsSync(gradle)) {
  let g = fs.readFileSync(gradle, 'utf8');
  g = g.replace(/versionCode\s+\d+/, `versionCode ${code}`).replace(/versionName\s+"[^"]*"/, `versionName "${version}"`);
  fs.writeFileSync(gradle, g);
}

const pbx = path.join(root, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
if (fs.existsSync(pbx)) {
  let x = fs.readFileSync(pbx, 'utf8');
  x = x.replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${version};`).replace(/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${code};`);
  fs.writeFileSync(pbx, x);
}
console.log(`Version set to ${version} (build ${code})`);
