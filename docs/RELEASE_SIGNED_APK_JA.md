# 署名済みRelease APKの公開手順

ImmuneChatは、`v`で始まるバージョンタグをGitHubへpushしたときだけ、GitHub Actionsで署名済みRelease APKを生成してGitHub Releasesへ公開します。`main`を更新しただけでは利用者向けReleaseは作成されません。

## 事前条件

GitHub Environment `release`に次のSecretsが登録されている必要があります。

- `IMMUNECHAT_KEYSTORE_BASE64`
- `IMMUNECHAT_KEYSTORE_PASSWORD`
- `IMMUNECHAT_KEY_ALIAS`
- `IMMUNECHAT_KEY_PASSWORD`

秘密値やキーストア本体はリポジトリへcommitしません。

## リリース手順

1. `android/app/build.gradle`の`versionCode`を必ず増やし、`versionName`を新しい版数へ変更します。
2. `package.json`と`package-lock.json`の版数を同じ値へ変更します。
3. Pull Requestを`main`へマージし、`Transport core`が成功したことを確認します。
4. 最新の`main`へ、`versionName`の先頭に`v`を付けたタグを作成してpushします。

PowerShellの例：

```powershell
git switch main
git pull --ff-only origin main
git tag -a v0.1.0-alpha.2 -m "ImmuneChat v0.1.0-alpha.2"
git push origin v0.1.0-alpha.2
```

タグpush後、`Signed Android release`ワークフローが次を実行します。

1. タグが`main`に含まれるコミットを指しているか確認
2. タグ、Android、npmの版数が一致しているか確認
3. 回帰テストとWebビルドを実行
4. Environment secretsから一時キーストアを復元
5. Release APKをビルド
6. `apksigner`で署名を検証
7. APKとSHA-256ファイルをGitHub Releasesへ添付

`-alpha`や`-beta`などを含むタグはPre-releaseとして公開し、それ以外はLatest releaseとして公開します。

初回確認やSecrets変更後は、GitHubの`Actions`から`Signed Android release`を選び、`Run workflow`で手動実行できます。手動実行では署名済みAPKをActions artifactとして生成しますが、タグやGitHub Releaseは作成しません。

## 安全装置

- `main`に含まれないコミットへのタグでは公開しません。
- タグと`versionName`が違う場合は公開しません。
- 署名用Secretが不足している場合はビルド前に停止します。
- 署名検証に失敗したAPKは公開しません。
- 同じタグのReleaseが既にある場合は上書きしません。

誤ったタグをpushした場合は、失敗したActionsのログを確認し、正しい版数の新しいタグを使用してください。公開済みタグを別コミットへ付け替える運用は避けます。
