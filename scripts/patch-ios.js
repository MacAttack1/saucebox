// Registers the saucebox:// URL scheme so the share extension can open the app.
const fs = require('fs');
const path = require('path');
const plistPath = path.join(__dirname, '..', 'ios', 'App', 'App', 'Info.plist');
let xml = fs.readFileSync(plistPath, 'utf8');
if (xml.includes('<string>saucebox</string>')) { console.log('URL scheme already present.'); process.exit(0); }
const entry = `	<key>CFBundleURLTypes</key>
	<array>
		<dict>
			<key>CFBundleURLName</key>
			<string>com.macattack1.saucebox</string>
			<key>CFBundleURLSchemes</key>
			<array><string>saucebox</string></array>
		</dict>
	</array>
`;
const end = xml.lastIndexOf('</dict>');
xml = xml.slice(0, end) + entry + xml.slice(end);
fs.writeFileSync(plistPath, xml);
console.log('Added saucebox:// URL scheme to Info.plist');
