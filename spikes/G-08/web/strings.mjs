// SPDX-License-Identifier: AGPL-3.0-only
// G-08 flow strings in English and Turkish (I-14). Google's own UI names are quoted as Google shows them in each
// language ("2-Step Verification" / "2 Adımlı Doğrulama", "App passwords" / "Uygulama şifreleri").
// {placeholders} must match between languages (tests/strings.test.mjs).

export const LINKS = {
  twoStep: 'https://myaccount.google.com/signinoptions/twosv',
  appPasswords: 'https://myaccount.google.com/apppasswords',
  security: 'https://myaccount.google.com/security',
  advancedProtection: 'https://landing.google.com/advancedprotection/',
  appPasswordsHelp: 'https://support.google.com/accounts/answer/185833',
};

export const STRINGS = {
  en: {
    'app.title': 'Connect Gmail',
    'app.prototype': 'Prototype: nothing you enter leaves this page.',
    'app.step': 'Step {n} of {total}',
    'action.continue': 'Continue',
    'action.back': 'Back',
    'action.restart': 'Start over',
    'action.copyLog': 'Copy session log',
    'action.copied': 'Session log copied',
    'action.open': 'Open in a new tab',

    'email.title': 'Which Gmail address do you want to connect?',
    'email.body': 'We use the address to tell a personal Gmail account from a Google Workspace (work or school) account.',
    'email.label': 'Email address',

    'advancedProtection.title': 'Is this account in Google’s Advanced Protection Program?',
    'advancedProtection.body': 'Advanced Protection is an opt-in program for people at high risk. If you never signed up for it, answer “No”. You can check under “Advanced Protection” on your Google Account security page.',
    'advancedProtection.yes': 'Yes, it is enrolled',
    'advancedProtection.no': 'No',

    'twoStep.title': 'Is 2-Step Verification on?',
    'twoStep.body': 'Google only offers app passwords when 2-Step Verification is on. You can see it on your Google Account security page.',
    'twoStep.yes': 'Yes, it is on',
    'twoStep.no': 'No, or I am not sure',

    'enableTwoStep.title': 'Turn on 2-Step Verification',
    'enableTwoStep.body': 'Open the 2-Step Verification page, sign in and follow Google’s steps (a phone prompt, an authenticator app or a security key). Come back here when it shows “On”.',
    'enableTwoStep.done': 'It is on now',
    'enableTwoStep.cannot': 'I am not allowed to turn it on',

    'createPassword.title': 'Create an app password for ToWhom',
    'createPassword.steps': '1. Open the “App passwords” page and sign in. 2. Type “ToWhom” as the app name and choose “Create”. 3. Google shows a 16-letter password in four groups. Copy it; Google shows it only once.',
    'createPassword.created': 'I copied the app password',
    'createPassword.missing': 'I do not see an “App passwords” page',

    'missingAppPasswords.title': 'The “App passwords” page is missing',
    'missingAppPasswords.body': 'Google hides it when 2-Step Verification is off, when only a security key is set up as the second step, or when the account is in Advanced Protection. Check these on your Google Account security page, then try again.',
    'missingAppPasswords.retry': 'Check 2-Step Verification again',

    'storageNote.title': 'Before you paste it: where the password goes',
    'storageNote.body': 'An app password gives full access to your mailbox. ToWhom sends it over an encrypted connection to the backend you chose and keeps it there, encrypted, in its credential vault.',
    'storageNote.points': 'It is never stored on this device. It is never written to logs. Only the backend’s mail connection decrypts it. You can revoke it at any time on Google’s “App passwords” page; disconnecting the mailbox in ToWhom deletes it at once.',
    'storageNote.accept': 'I understand, continue',

    'enterPassword.title': 'Paste the app password',
    'enterPassword.body': 'Paste the 16 letters exactly as Google showed them. Spaces do not matter.',
    'enterPassword.label': 'App password',

    'done.title': 'All steps completed',
    'done.body': 'In the real app ToWhom would now test the connection to Gmail. This prototype stops here and has sent nothing.',

    'blockedAdvancedProtection.title': 'Gmail cannot be connected with this account',
    'blockedAdvancedProtection.body': 'Accounts in Advanced Protection cannot create app passwords, and ToWhom has no other way to reach Gmail yet. Leaving Advanced Protection only for ToWhom is not recommended. You can connect another mailbox instead.',

    'blockedAdmin.title': 'Your organization’s admin has to allow this',
    'blockedAdmin.body': 'In Google Workspace the admin decides whether people may turn on 2-Step Verification, create app passwords and use IMAP. You can send your admin this message:',
    'blockedAdmin.message': 'Please allow 2-Step Verification, app passwords and IMAP access for {account} so I can connect my mailbox to an IMAP email client.',
    'blockedAdmin.account': 'my account',

    'error.emailInvalid': 'Enter a full email address, like name@gmail.com.',
    'error.passwordEmpty': 'Paste the app password first.',
    'error.passwordLength': 'An app password has exactly 16 letters. Copy it again from Google’s page.',
    'error.passwordNotAppPassword': 'This looks like your Google account password. Use the 16-letter app password Google created for ToWhom instead.',
  },
  tr: {
    'app.title': 'Gmail bağla',
    'app.prototype': 'Prototip: girdiğiniz hiçbir şey bu sayfanın dışına çıkmaz.',
    'app.step': 'Adım {n} / {total}',
    'action.continue': 'Devam',
    'action.back': 'Geri',
    'action.restart': 'Baştan başla',
    'action.copyLog': 'Oturum kaydını kopyala',
    'action.copied': 'Oturum kaydı kopyalandı',
    'action.open': 'Yeni sekmede aç',

    'email.title': 'Hangi Gmail adresini bağlamak istiyorsunuz?',
    'email.body': 'Adresten kişisel Gmail hesabı mı yoksa Google Workspace (iş veya okul) hesabı mı olduğunu anlarız.',
    'email.label': 'E-posta adresi',

    'advancedProtection.title': 'Bu hesap Google’ın Gelişmiş Koruma Programı’nda mı?',
    'advancedProtection.body': 'Gelişmiş Koruma, yüksek risk altındaki kişiler için isteğe bağlı bir programdır. Hiç kaydolmadıysanız “Hayır” deyin. Google Hesabı güvenlik sayfanızdaki “Gelişmiş Koruma” bölümünden kontrol edebilirsiniz.',
    'advancedProtection.yes': 'Evet, kayıtlı',
    'advancedProtection.no': 'Hayır',

    'twoStep.title': '2 Adımlı Doğrulama açık mı?',
    'twoStep.body': 'Google uygulama şifresini yalnız 2 Adımlı Doğrulama açıkken verir. Durumu Google Hesabı güvenlik sayfanızda görebilirsiniz.',
    'twoStep.yes': 'Evet, açık',
    'twoStep.no': 'Hayır ya da emin değilim',

    'enableTwoStep.title': '2 Adımlı Doğrulama’yı açın',
    'enableTwoStep.body': '2 Adımlı Doğrulama sayfasını açın, oturum açın ve Google’ın adımlarını izleyin (telefon bildirimi, doğrulama uygulaması ya da güvenlik anahtarı). “Açık” yazdığında buraya dönün.',
    'enableTwoStep.done': 'Artık açık',
    'enableTwoStep.cannot': 'Açmama izin verilmiyor',

    'createPassword.title': 'ToWhom için bir uygulama şifresi oluşturun',
    'createPassword.steps': '1. “Uygulama şifreleri” sayfasını açın ve oturum açın. 2. Uygulama adı olarak “ToWhom” yazıp “Oluştur”u seçin. 3. Google dörder harflik dört grup hâlinde 16 harflik bir şifre gösterir. Kopyalayın; Google onu yalnız bir kez gösterir.',
    'createPassword.created': 'Uygulama şifresini kopyaladım',
    'createPassword.missing': '“Uygulama şifreleri” sayfasını göremiyorum',

    'missingAppPasswords.title': '“Uygulama şifreleri” sayfası görünmüyor',
    'missingAppPasswords.body': 'Google bu sayfayı 2 Adımlı Doğrulama kapalıyken, ikinci adım olarak yalnız güvenlik anahtarı kuruluyken ya da hesap Gelişmiş Koruma’dayken gizler. Bunları Google Hesabı güvenlik sayfanızda kontrol edip yeniden deneyin.',
    'missingAppPasswords.retry': '2 Adımlı Doğrulama’yı yeniden kontrol et',

    'storageNote.title': 'Yapıştırmadan önce: şifre nereye gidiyor',
    'storageNote.body': 'Uygulama şifresi posta kutunuza tam erişim verir. ToWhom onu şifreli bir bağlantıyla seçtiğiniz sunucuya (backend) gönderir ve orada, kimlik kasasında şifrelenmiş olarak saklar.',
    'storageNote.points': 'Bu cihazda asla saklanmaz. Asla günlüklere yazılmaz. Yalnız sunucudaki posta bağlantısı onu çözer. Google’ın “Uygulama şifreleri” sayfasından istediğiniz an iptal edebilirsiniz; posta kutusunun ToWhom’daki bağlantısını kestiğinizde hemen silinir.',
    'storageNote.accept': 'Anladım, devam et',

    'enterPassword.title': 'Uygulama şifresini yapıştırın',
    'enterPassword.body': '16 harfi Google’ın gösterdiği gibi yapıştırın. Boşluklar önemli değil.',
    'enterPassword.label': 'Uygulama şifresi',

    'done.title': 'Bütün adımlar tamam',
    'done.body': 'Gerçek uygulamada ToWhom şimdi Gmail bağlantısını sınardı. Bu prototip burada durur ve hiçbir şey göndermedi.',

    'blockedAdvancedProtection.title': 'Bu hesapla Gmail bağlanamaz',
    'blockedAdvancedProtection.body': 'Gelişmiş Koruma’daki hesaplar uygulama şifresi oluşturamaz ve ToWhom’un Gmail’e şimdilik başka bir yolu yok. Gelişmiş Koruma’dan yalnız ToWhom için çıkmanız önerilmez. Bunun yerine başka bir posta kutusu bağlayabilirsiniz.',

    'blockedAdmin.title': 'Kuruluşunuzun yöneticisinin izin vermesi gerekiyor',
    'blockedAdmin.body': 'Google Workspace’te 2 Adımlı Doğrulama’yı açmaya, uygulama şifresi oluşturmaya ve IMAP kullanmaya yönetici karar verir. Yöneticinize şu mesajı gönderebilirsiniz:',
    'blockedAdmin.message': 'Posta kutumu bir IMAP e-posta istemcisine bağlayabilmem için {account} için 2 Adımlı Doğrulama’ya, uygulama şifrelerine ve IMAP erişimine izin verir misiniz?',
    'blockedAdmin.account': 'hesabım',

    'error.emailInvalid': 'ad@gmail.com gibi tam bir e-posta adresi girin.',
    'error.passwordEmpty': 'Önce uygulama şifresini yapıştırın.',
    'error.passwordLength': 'Uygulama şifresi tam 16 harftir. Google’ın sayfasından yeniden kopyalayın.',
    'error.passwordNotAppPassword': 'Bu, Google hesap şifreniz gibi görünüyor. Bunun yerine Google’ın ToWhom için oluşturduğu 16 harflik uygulama şifresini kullanın.',
  },
};

/** Looks up a string and fills {placeholders}; a missing key throws so a gap shows up in the click-through test. */
export function t(lang, key, vars = {}) {
  const s = STRINGS[lang]?.[key];
  if (s === undefined) throw new Error(`missing string ${lang}:${key}`);
  return s.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`));
}
