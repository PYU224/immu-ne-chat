# Immu(ne)Chat — Experimental P2P Android messenger

**English** | [日本語](README.ja.md)

[![Transport core CI](https://github.com/PYU224/immu-ne-chat/actions/workflows/transport-core.yml/badge.svg?branch=main)](https://github.com/PYU224/immu-ne-chat/actions/workflows/transport-core.yml)
[![Signed Android release](https://github.com/PYU224/immu-ne-chat/actions/workflows/signed-release.yml/badge.svg)](https://github.com/PYU224/immu-ne-chat/actions/workflows/signed-release.yml)

Immu(ne)Chat is an experimental messenger for nearby Android devices, designed to make local communication possible when internet access is unreliable or unavailable. It uses Bluetooth Low Energy (BLE) and Wi-Fi Aware for nearby communication. Remote communication through Nostr relays requires internet access.

**Download:** signed test APKs are published on [GitHub Releases](https://github.com/PYU224/immu-ne-chat/releases) and [Zapstore](https://zapstore.dev/apps/chat.immunechat.app).

<img src="sample.jpg" width="320" alt="Immu(ne)Chat screenshot">
<img src="sample2.jpg" width="320" alt="Immu(ne)Chat screenshot">
<img src="sample3.jpg" width="320" alt="Immu(ne)Chat screenshot">

*These screenshots show an earlier Japanese interface.*

## Why PYU is building this

**PYU is developing Immu(ne)Chat as part of personal efforts to support Moldova.** PYU rents servers from Moldovan companies and has donated through AAR Japan to Ukrainian refugees in Moldova. This app is an independent personal project; these activities do not imply an affiliation with or endorsement by AAR Japan or the server providers.

The aim is to help nearby people stay in touch when internet service is unavailable, including during disruptions. This is a development goal, not a guarantee of emergency communications: the app is still experimental, and background delivery remains under investigation.

The name “Immu(ne)Chat” also plays on “Inmu” (淫夢), a Japanese internet meme community that PYU hopes to interest in the project, while welcoming people drawn to its offline communication goals and the support for Moldova behind it.

The first public test took place around Onionket 11 on August 29–30, 2026. It was not an official event app or endorsed by the organizers. Development continues beyond that event.

## Languages

- English is the default and fallback language.
- On first launch, a Japanese device language selects Japanese; other device languages select English.
- Change the language under **Settings → Language**. The saved choice takes precedence on later launches.
- The initial setup, main screens, file confirmation dialogs, and notification text support English and Japanese. Existing notification text may remain in its original language until the notification is posted again. Diagnostic event names and raw technical logs are kept stable for troubleshooting.

## Transports

| Transport | Use | Internet required |
| --- | --- | --- |
| BLE | Nearby discovery, short messages, control data | No |
| Wi-Fi Aware (NAN) | Nearby communication and file transfers on compatible Android devices; no access point needed | No |
| Nostr | Remote communication through relays | Yes |

Nearby modes require both devices to be within radio range, with the necessary permissions and radios enabled. They do not directly connect distant devices. Use the same transport mode on both devices for comparison tests. **Local only** disables Nostr and uses BLE / Wi-Fi Aware.

## Test status and limitations

- Short BLE messages, delivery acknowledgements, rediscovery after restart, and screen-off reconnection were verified on August 28, 2026, between a Pixel 6a (Android 17) and Xiaomi XIG03 (Android 15).
- Bidirectional file-transfer tests on September 16 confirmed that cancelling at the sender closes the recipient's pending file confirmation.
- **Delivery after swiping the app away and putting the device to sleep is not yet reliable.** Delayed messages have arrived after reopening the app and retrying. PR #33 adds diagnostics; it is not a background-delivery fix. Device tests of those diagnostics are still pending.
- File attachments now use Wi-Fi Aware binary transfer. Longer text can still fall back to a heavier TCP transfer path and needs further investigation.
- Delivery, persistence, reconnection, dense crowds, congestion, and battery consumption require further testing. Device power-management policies can affect behavior.
- Nearby radios and internet relays may expose presence or communication metadata. There has been no independent security audit.
- This experimental app must not be relied on for emergency calls or safety-critical communications. It does not replace Tor, a VPN, or OnionShare.

## Installation and first test

There is no app-store distribution yet. Use a signed APK attached to [GitHub Releases](https://github.com/PYU224/immu-ne-chat/releases), when available, and verify the accompanying SHA-256 checksum. CI artifacts are for development testing, not normal user releases.

1. Update both devices to the same app version.
2. Install the APK and allow the Android permissions needed for the selected transport, including Bluetooth / nearby devices and notifications. Location may also be needed.
3. Create or import an account and keep your private key / recovery information safe.
4. For the first nearby test, select **Diagnostic: BLE only** on both devices, keep both apps open, and send a short message in each direction.
5. Confirm delivery status before testing screen-off or task removal separately.

Uninstalling the app or clearing its data can remove local accounts, conversations, settings, and logs.

## Development

Requires Node.js 24, JDK 21, and the Android SDK.

```bash
npm ci
npm test
npm run build
npx cap sync android
cd android
bash ./gradlew assembleDebug assembleRelease
```

Pull requests run JavaScript and Kotlin tests, type checking, the web build, Capacitor synchronization, and Android Debug / unsigned Release builds. The signed-release workflow generates a signed APK and SHA-256 checksum for manual runs or `v*` tags.

## Project documents

The following detailed documents are currently primarily in Japanese:

- [Release notes](RELEASE_NOTES.md) and [changelog](CHANGELOG.md)
- [Roadmap](ROADMAP.md) and [support policy](SUPPORT.md)
- [Privacy notice](PRIVACY.md) and [security policy](SECURITY.md)
- [Background receive test instructions](docs/BACKGROUND_RECEIVE_DIAGNOSTICS_JA.md)
- [Report a bug](https://github.com/PYU224/immu-ne-chat/issues/new?template=bug_report.yml)

## License

ImmuneChat is released under the [MIT License](LICENSE). Distribution channels are tracked in [Issue #26](https://github.com/PYU224/immu-ne-chat/issues/26).

