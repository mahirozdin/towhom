// SPDX-License-Identifier: AGPL-3.0-only
// Configuration patches applied to the generated native projects after `cap add` / `cap sync` (P6.09). The projects
// are generated, gitignored and never committed (I-01); these idempotent text patches are the only changes made to
// them — configuration, not native code:
//   - AndroidManifest.xml: the towhom://auth/callback deep link on MainActivity, no backup of the encrypted cache
//     (its Keystore key never leaves the device, a restored copy could not be read), no cleartext traffic;
//   - Info.plist: the towhom URL scheme for the sign-in redirect;
//   - project.pbxproj: PrivacyInfo.xcprivacy (src/privacy.cjs) as a resource of the App target (P16.09, S-05);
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

const PRIVACY_FILE = 'PrivacyInfo.xcprivacy';
// Fixed object IDs (24 hex digits, a "70F4" prefix no Capacitor template uses) keep the patch idempotent.
const PRIVACY_REF = '70F400000000000000000001';
const PRIVACY_BUILD = '70F400000000000000000002';

function insertAfter(text, anchor, insert, what) {
  const at = text.indexOf(anchor);
  if (at < 0) fail(`no ${what}`);
  const end = at + anchor.length;
  return text.slice(0, end) + insert + text.slice(end);
}

/** project.pbxproj: PrivacyInfo.xcprivacy in the App group and the App target's Resources phase; idempotent. */
function patchPbxproj(pbx) {
  if (pbx.includes(PRIVACY_REF)) return pbx;
  if (pbx.includes(PRIVACY_FILE)) fail(`project already references another ${PRIVACY_FILE}`);
  let out = insertAfter(pbx, '/* Begin PBXBuildFile section */\n',
    `\t\t${PRIVACY_BUILD} /* ${PRIVACY_FILE} in Resources */ = {isa = PBXBuildFile; fileRef = ${PRIVACY_REF} /* ${PRIVACY_FILE} */; };\n`,
    'PBXBuildFile section');
  out = insertAfter(out, '/* Begin PBXFileReference section */\n',
    `\t\t${PRIVACY_REF} /* ${PRIVACY_FILE} */ = {isa = PBXFileReference; lastKnownFileType = text.xml; path = ${PRIVACY_FILE}; sourceTree = "<group>"; };\n`,
    'PBXFileReference section');
  // The App group lists Info.plist; the Resources phase lists capacitor.config.json (both templates, SPM and pods).
  const plist = out.match(/\n(\t+)[0-9A-F]{24} \/\* Info\.plist \*\/,\n/);
  if (!plist) fail('no Info.plist in the App group');
  out = insertAfter(out, plist[0], `${plist[1]}${PRIVACY_REF} /* ${PRIVACY_FILE} */,\n`, 'Info.plist group entry');
  const res = out.match(/\n(\t+)[0-9A-F]{24} \/\* capacitor\.config\.json in Resources \*\/,\n/);
  if (!res) fail('no capacitor.config.json in the Resources phase');
  out = insertAfter(out, res[0], `${res[1]}${PRIVACY_BUILD} /* ${PRIVACY_FILE} in Resources */,\n`, 'Resources entry');
  return out;
}

function patchGradleWrapper(props) {
  if (!/^distributionUrl=/m.test(props)) fail('no distributionUrl');
  return props.replace(/^distributionUrl=.*$/m, `distributionUrl=${GRADLE_DIST}`);
}

function localProperties(sdkDir) {
  return `sdk.dir=${sdkDir}\n`;
}

module.exports = {
  SCHEME, GRADLE_DIST, MARK, PRIVACY_FILE, patchManifest, patchInfoPlist, patchPbxproj, patchGradleWrapper, localProperties,
};
