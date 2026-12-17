// SPDX-License-Identifier: AGPL-3.0-only
// Store privacy declarations of the official mobile apps (P16.09, store checklist S-05, S-06, S-12; the deletion answer
// and web link S-04, P16.13): one data inventory from which the iOS privacy manifest (PrivacyInfo.xcprivacy, written
// into the generated project by scripts/native.cjs) and the Play data safety answers are derived, plus the Android permission allowlist. Source of the inventory: the
// data ownership matrix (docs/architecture/data-model.md) and I-06 / I-15. These are draft answers checked against the
// stores' current forms at submission (P18.03, M19); nothing here is a compliance claim.
'use strict';

const APP_FUNCTIONALITY = 'NSPrivacyCollectedDataTypePurposeAppFunctionality';

/**
 * Data the official app sends to the ToWhom backend and the backend keeps beyond the request (the stores' meaning of
 * "collected"). Every entry: linked to the user, never used for tracking, never shared with third parties, app
 * functionality only (no ads, no analytics, no data sale: docs/security/privacy-compliance.md).
 */
const DATA_INVENTORY = Object.freeze([
  {
    id: 'email-address', apple: 'NSPrivacyCollectedDataTypeEmailAddress',
    play: { category: 'Personal info', type: 'Email address' }, optional: false,
    why: 'ToWhom account sign-in and the addresses of the connected mailboxes',
  },
  {
    id: 'emails', apple: 'NSPrivacyCollectedDataTypeEmailsOrTextMessages',
    play: { category: 'Messages', type: 'Emails' }, optional: false,
    why: 'mail metadata (sender, recipients, subject: field-encrypted) and classification; bodies are processed transiently, never stored (I-06)',
  },
  {
    id: 'other-user-content', apple: 'NSPrivacyCollectedDataTypeOtherUserContent',
    play: { category: 'App activity', type: 'Other user-generated content' }, optional: true,
    why: 'custom box text, automation policies and reminders the user saves',
  },
  {
    id: 'user-id', apple: 'NSPrivacyCollectedDataTypeUserID',
    play: { note: 'Play has no user-ID data type; the account is declared through its email address (Personal info)' },
    optional: false, why: 'the ToWhom account and organization identifiers',
  },
  {
    id: 'device-id', apple: 'NSPrivacyCollectedDataTypeDeviceID',
    play: { category: 'Device or other IDs', type: 'Device or other IDs' }, optional: true,
    why: 'the push token and device/session identifier for wake-up hints and session management',
  },
  {
    id: 'purchase-history', apple: 'NSPrivacyCollectedDataTypePurchaseHistory',
    play: { category: 'Financial info', type: 'Purchase history' }, optional: true,
    why: 'plan, subscription and credit ledger (statutory retention)',
  },
].map((d) => Object.freeze({ ...d, linked: true, tracking: false, shared: false, purposes: Object.freeze([APP_FUNCTIONALITY]) })));

/** Not collected today. Opt-in telemetry (I-15) becomes a declared type when it ships, in the same change. */
const NOT_COLLECTED = Object.freeze([
  'location', 'contacts (address book)', 'photos or videos', 'audio', 'health or fitness', 'browsing or search history',
  'crash data, performance data, product interaction (no telemetry ships yet; it stays opt-in, I-15)',
  'advertising data', 'provider passwords (stored only in the backend vault, never on the device: I-10)',
]);

const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const bool = (b) => (b ? '<true/>' : '<false/>');

/**
 * The app target's PrivacyInfo.xcprivacy. The app target has no native code of its own (I-01), so it accesses no
 * required-reason API itself; the Capacitor runtime and each plugin ship their own manifest for their code.
 */
function privacyManifest(inventory = DATA_INVENTORY) {
  const types = inventory.map((d) => `\t\t<dict>
\t\t\t<key>NSPrivacyCollectedDataType</key>
\t\t\t<string>${xmlEscape(d.apple)}</string>
\t\t\t<key>NSPrivacyCollectedDataTypeLinked</key>
\t\t\t${bool(d.linked)}
\t\t\t<key>NSPrivacyCollectedDataTypeTracking</key>
\t\t\t${bool(d.tracking)}
\t\t\t<key>NSPrivacyCollectedDataTypePurposes</key>
\t\t\t<array>
${d.purposes.map((p) => `\t\t\t\t<string>${xmlEscape(p)}</string>`).join('\n')}
\t\t\t</array>
\t\t</dict>
`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>NSPrivacyTracking</key>
\t<false/>
\t<key>NSPrivacyTrackingDomains</key>
\t<array/>
\t<key>NSPrivacyCollectedDataTypes</key>
\t<array>
${types}\t</array>
\t<key>NSPrivacyAccessedAPITypes</key>
\t<array/>
</dict>
</plist>
`;
}

/**
 * Path of the web client's public account-deletion page (P16.13, store checklist S-04: Play's account-deletion web
 * link). The client answers it (apps/client/src/features/settings/accountData.ts ACCOUNT_DELETION_PATH; the test checks
 * both name the same path).
 */
const ACCOUNT_DELETION_PATH = '/delete-account';

/**
 * The account-deletion URL for the Play listing on a web origin (`https://host[:port]`, an optional trailing slash).
 * The official web origin waits for the domain (M03); the URL is entered at submission (P18.03, M19).
 */
function accountDeletionUrl(webOrigin) {
  const m = /^https:\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)\/?$/.exec(typeof webOrigin === 'string' ? webOrigin : '');
  if (!m) throw new Error(`account deletion link: ${String(webOrigin)} is not an https origin`);
  return `https://${m[1]}${ACCOUNT_DELETION_PATH}`;
}

/** The Play data safety answers derived from the same inventory. */
function dataSafety(inventory = DATA_INVENTORY) {
  return {
    collectsData: inventory.length > 0,
    sharesData: inventory.some((d) => d.shared),
    encryptedInTransit: true,
    // P16.13 (S-04): deletion is requested in the app (Settings → Your data, `DELETE /v1/me`) and through the public
    // web link (accountDeletionUrl); the erase completes within the ADR-0015 rule.
    deletionRequest: true,
    accountDeletion: { inApp: true, webPath: ACCOUNT_DELETION_PATH },
    types: inventory.filter((d) => !d.play.note).map((d) => ({
      category: d.play.category, type: d.play.type, collected: true, shared: d.shared,
      ephemeral: false, required: !d.optional, purposes: ['App functionality'],
    })),
  };
}

/**
 * Android permissions the official app may request (S-12: only what a feature uses). The app manifest declares
 * INTERNET; the push plugin's Firebase dependency merges the rest at build time.
 */
const ALLOWED_PERMISSIONS = Object.freeze({
  'android.permission.INTERNET': 'talk to the ToWhom backend',
  'android.permission.POST_NOTIFICATIONS': 'show new-mail notifications (Android 13+ runtime prompt)',
  'android.permission.ACCESS_NETWORK_STATE': 'Firebase Messaging: connectivity for push delivery',
  'android.permission.WAKE_LOCK': 'Firebase Messaging: handle a wake-up hint',
  'com.google.android.c2dm.permission.RECEIVE': 'Firebase Messaging: receive push messages',
});
/** Matches the dynamic-receiver permission AndroidX declares under the app id. */
const APP_SCOPED = /\.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION$/;

/** Permissions requested in one or more AndroidManifest.xml texts that the allowlist does not cover. */
function checkPermissions(manifests) {
  const out = [];
  for (const xml of manifests) {
    for (const m of String(xml).matchAll(/<uses-permission(?:-sdk-23)?\b[^>]*android:name="([^"]+)"/g)) {
      const name = m[1];
      if (!Object.hasOwn(ALLOWED_PERMISSIONS, name) && !APP_SCOPED.test(name) && !out.includes(name)) out.push(name);
    }
  }
  return out.map((n) => `${n} is not an allowed permission (store checklist S-12: add it with a reason first)`);
}

module.exports = {
  APP_FUNCTIONALITY, DATA_INVENTORY, NOT_COLLECTED, ALLOWED_PERMISSIONS, ACCOUNT_DELETION_PATH,
  privacyManifest, dataSafety, checkPermissions, accountDeletionUrl,
};
