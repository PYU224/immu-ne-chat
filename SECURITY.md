# Security Policy

## Supported versions

ImmuneChat is under active development. Security fixes are applied only to the latest published pre-release.

| Version | Supported |
|---|---|
| 0.1.0-alpha.1 | Yes |
| Earlier builds | No |

All communicating devices should use the same version. Protocol compatibility between old and new builds is not guaranteed.

## Reporting a vulnerability

Do not include private keys, recovery information, personal messages, unredacted debug logs, or working exploit details in a public issue.

Preferred reporting route:

1. Use GitHub Private Vulnerability Reporting / Security Advisories when it is enabled for this repository.
2. If private reporting is unavailable, contact the repository owner through the contact method shown on the owner's GitHub profile. A public issue may contain only a short request for a private contact channel, without vulnerability details.

For ordinary bugs without a security impact, use the bug report form.

Please include the affected app version, Android version, device model, transport mode, reproduction conditions, and the smallest redacted log needed to identify the issue.

## Security scope and limitations

- Message content is intended to pass through the shared NIP-44 encryption layer on BLE, Wi-Fi Aware, and Nostr transports.
- Encryption failures must fail closed; plaintext fallback is not an accepted behavior.
- BLE and Wi-Fi Aware can reveal that a device is nearby. Nostr relays and network providers may observe metadata such as timing and connection information.
- The app has not received an independent third-party security audit.
- ImmuneChat is not a substitute for Tor, a VPN, OnionShare, emergency communications, or other systems whose failure could endanger life, property, or legal rights.
- Debug logs may contain public keys, device details, session identifiers, peer identifiers, and transport timing. Review and redact them before sharing.
- Never submit an account private key.

## Disclosure

After a report is confirmed, a fix should be prepared before technical details are published. Release notes should identify the affected and fixed versions without exposing users to an unpatched exploit.

---

# セキュリティ方針（日本語要約）

セキュリティ上の問題は、可能であればGitHubのPrivate Vulnerability Reporting／Security Advisoriesから報告してください。利用できない場合は、リポジトリ所有者のGitHubプロフィールに記載された連絡方法を使用してください。公開Issueへ秘密鍵、個人メッセージ、未編集ログ、再現可能な攻撃手順を書かないでください。

ImmuneChatは開発中で、第三者監査を受けていません。緊急通報、救命、防災、その他失敗が重大な影響を与える通信には使用しないでください。