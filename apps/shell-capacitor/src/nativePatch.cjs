// SPDX-License-Identifier: AGPL-3.0-only
// Configuration patches applied to the generated native projects after `cap add` / `cap sync` (P6.09). The projects
// are generated, gitignored and never committed (I-01); these idempotent text patches are the only changes made to
// them — configuration, not native code:
//   - AndroidManifest.xml: the towhom://auth/callback deep link on MainActivity, no backup of the encrypted cache
//     (its Keystore key never leaves the device, a restored copy could not be read), no cleartext traffic;
//   - Info.plist: the towhom URL scheme for the sign-in redirect;
//   - gradle-wrapper.properties: the machine's single Gradle 9.8.2 -bin distribution;
//   - local.properties: the Android SDK location.
'use strict';

const SCHEME = 'towhom';
const GRADLE_DIST = 'https\\://services.gradle.org/distributions/gradle-9.8.2-bin.zip';
const MARK = 'towhom-auth-callback';

const DEEP_LINK = `
            <!-- ${MARK}: sign-in redirect ${SCHEME}://auth/callback (RFC 8252 §7.1) -->
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="${SCHEME}" android:host="auth" android:path="/callback" />
            </intent-filter>
`;

function fail(what) {
  throw new Error(`native patch: ${what} (template changed? update src/nativePatch.cjs)`);
}

function setAttr(xml, tagStart, attr, value) {
  const at = xml.indexOf(tagStart);
  if (at < 0) fail(`no ${tagStart}`);
  const end = xml.indexOf('>', at);
  const tag = xml.slice(at, end);
  const re = new RegExp(`\\s${attr}="[^"]*"`);
  const next = re.test(tag) ? tag.replace(re, ` ${attr}="${value}"`) : `${tag}\n        ${attr}="${value}"`;
  return xml.slice(0, at) + next + xml.slice(end);
}

function patchManifest(xml) {
  let out = setAttr(xml, '<application', 'android:allowBackup', 'false');
  out = setAttr(out, '<application', 'android:usesCleartextTraffic', 'false');
  if (!out.includes(MARK)) {
    const activity = out.indexOf('android:name=".MainActivity"');
    if (activity < 0) fail('no MainActivity');
    const close = out.indexOf('</activity>', activity);
    if (close < 0) fail('no </activity>');
    out = out.slice(0, close) + DEEP_LINK.trimStart() + '\n        ' + out.slice(close);
  }
  return out;
}

const URL_TYPES = `\t<key>CFBundleURLTypes</key>
\t<array>
\t\t<dict>
\t\t\t<key>CFBundleURLName</key>
\t\t\t<string>${MARK}</string>
\t\t\t<key>CFBundleURLSchemes</key>
\t\t\t<array>
\t\t\t\t<string>${SCHEME}</string>
\t\t\t</array>
\t\t</dict>
\t</array>
`;

function patchInfoPlist(xml) {
  if (xml.includes(MARK)) return xml;
  if (xml.includes('<key>CFBundleURLTypes</key>')) fail('Info.plist already has CFBundleURLTypes');
  const end = xml.lastIndexOf('</dict>\n</plist>');
  if (end < 0) fail('no closing </dict></plist>');
  return xml.slice(0, end) + URL_TYPES + xml.slice(end);
}

function patchGradleWrapper(props) {
  if (!/^distributionUrl=/m.test(props)) fail('no distributionUrl');
  return props.replace(/^distributionUrl=.*$/m, `distributionUrl=${GRADLE_DIST}`);
}

function localProperties(sdkDir) {
  return `sdk.dir=${sdkDir}\n`;
}

module.exports = { SCHEME, GRADLE_DIST, MARK, patchManifest, patchInfoPlist, patchGradleWrapper, localProperties };
