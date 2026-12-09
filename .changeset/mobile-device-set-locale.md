---
'@e2e-dev/mobile': patch
---

Add `device.setLocale(locale)`, which sets the device's language and region from a BCP 47 tag (`'fr-FR'`, `'zh-Hans-CN'`) on an iOS simulator or an Android 8.0 or newer device, through agent-device's `settings locale`. When the test ends, the engine puts back the locale the device had before the test's first `setLocale`.
