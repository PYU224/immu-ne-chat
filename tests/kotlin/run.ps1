# MeshProtocol の純ロジック単体テストを実行する (Windows / PowerShell)
#
# Gradle も Android SDK も エミュレータも不要。JVM だけで動きます。
# 初回のみ Kotlin コンパイラ (約86MB) を自動ダウンロードします。
#
# 使い方: リポジトリのルートで
#   powershell -ExecutionPolicy Bypass -File tests\kotlin\run.ps1

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = (Resolve-Path (Join-Path $here '..\..')).Path
$work = Join-Path $here '.work'
$kotlinVersion = '2.1.0'

# --- Kotlin コンパイラの用意 ---
$kotlinc = Join-Path $work 'kotlinc\bin\kotlinc.bat'
if (-not (Test-Path $kotlinc)) {
    Write-Host 'Kotlin compiler を取得しています (初回のみ、約86MB)...'
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    $zip = Join-Path $work 'kotlin-compiler.zip'
    $url = 'https://github.com/JetBrains/kotlin/releases/download/v' + $kotlinVersion + '/kotlin-compiler-' + $kotlinVersion + '.zip'
    Invoke-WebRequest -Uri $url -OutFile $zip
    Expand-Archive -Path $zip -DestinationPath $work -Force
    Remove-Item $zip
}

# --- MeshProtocol.kt の場所 ---
# 見つからない場合はリポジトリ全体から探す
$src = Join-Path $root 'ble-mesh-plugin\android\src\main\java\chat\immunechat\blemesh'
$meshProtocol = Join-Path $src 'MeshProtocol.kt'
if (-not (Test-Path $meshProtocol)) {
    Write-Host 'MeshProtocol.kt を探しています...'
    $found = Get-ChildItem -Path $root -Filter 'MeshProtocol.kt' -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $found) {
        Write-Host 'MeshProtocol.kt が見つかりませんでした。' -ForegroundColor Red
        exit 1
    }
    $meshProtocol = $found.FullName
    Write-Host ('  -> ' + $meshProtocol)
}

$shimOut = Join-Path $work 'shimout'
$testOut = Join-Path $work 'testout'
$stdlib  = Join-Path $work 'kotlinc\lib\kotlin-stdlib.jar'

$androidShim   = Join-Path $here 'shim\AndroidShim.kt'
$jsonShim      = Join-Path $here 'shim\JsonShim.kt'
$capacitorShim = Join-Path $here 'shim\CapacitorShim.kt'
$testFile      = Join-Path $here 'MeshProtocolTest.kt'

Write-Host 'shim をコンパイル中...'
& $kotlinc -nowarn -d $shimOut $androidShim $jsonShim
if ($LASTEXITCODE -ne 0) { exit 1 }

Write-Host 'MeshProtocol とテストをコンパイル中...'
& $kotlinc -classpath $shimOut -nowarn -d $testOut $meshProtocol $testFile $capacitorShim
if ($LASTEXITCODE -ne 0) { exit 1 }

$classpath = ($shimOut, $testOut, $stdlib) -join [System.IO.Path]::PathSeparator

Write-Host '実行:'
& java '-Dfile.encoding=UTF-8' '-Dstdout.encoding=UTF-8' -cp $classpath 'chat.immunechat.blemesh.MeshProtocolTestKt'
if ($LASTEXITCODE -ne 0) { exit 1 }
$terminalSource = Join-Path $root 'android/app/src/main/java/chat/immunechat/app/AttachmentTerminals.kt'
$terminalTest = Join-Path $here 'AttachmentTerminalsTest.kt'
& $kotlinc -nowarn -d $testOut $terminalSource $terminalTest
if ($LASTEXITCODE -ne 0) { exit 1 }
& java -cp $classpath 'chat.immunechat.app.AttachmentTerminalsTestKt'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $kotlinc -nowarn -d $testOut `
    (Join-Path $src 'BleScanOwnership.kt') `
    (Join-Path $here 'BleScanOwnershipTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp "$testOut;$stdlib" chat.immunechat.blemesh.BleScanOwnershipTestKt
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $kotlinc -nowarn -d $testOut `
    (Join-Path $root 'android/app/src/main/java/chat/immunechat/app/LocalReadyFrame.kt') `
    (Join-Path $root 'android/app/src/main/java/chat/immunechat/app/LocalCipher.kt') `
    (Join-Path $here 'LocalReadyFrameTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp $classpath 'chat.immunechat.app.LocalReadyFrameTestKt'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

foreach ($name in @('LocalCipher', 'LocalOfferPolicy')) {
    & $kotlinc -nowarn -d $testOut `
        (Join-Path $root "android/app/src/main/java/chat/immunechat/app/$name.kt") `
        (Join-Path $here "${name}Test.kt")
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & java -cp $classpath "chat.immunechat.app.${name}TestKt"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

& $kotlinc -nowarn -d $testOut `
    (Join-Path $root 'android/app/src/main/java/chat/immunechat/app/AwareOperation.kt') `
    (Join-Path $src 'BleScanRefresh.kt') `
    (Join-Path $here 'LocalRecoveryTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp $classpath 'chat.immunechat.app.LocalRecoveryTestKt'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $kotlinc -nowarn -d $testOut `
    (Join-Path $src 'BleConnectionProbe.kt') `
    (Join-Path $here 'BleConnectionProbeTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp $classpath 'chat.immunechat.blemesh.BleConnectionProbeTestKt'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

foreach ($name in @('NanRecovery', 'NanMetadataRecovery', 'AwareSessionOwner', 'AttachmentStartGate')) {
    & $kotlinc -nowarn -d $testOut `
        (Join-Path $root "android/app/src/main/java/chat/immunechat/app/$name.kt") `
        (Join-Path $here "${name}Test.kt")
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & java -cp $classpath "chat.immunechat.app.${name}TestKt"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
& $kotlinc -nowarn -d $testOut `
    (Join-Path $root 'android/app/src/main/java/chat/immunechat/app/AttachmentTerminals.kt') `
    (Join-Path $root 'android/app/src/main/java/chat/immunechat/app/LocalCancellation.kt') `
    (Join-Path $here 'LocalCancellationTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp $classpath 'chat.immunechat.app.LocalCancellationTestKt'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }


& $kotlinc -nowarn -d $testOut `
    (Join-Path $root 'android/app/src/main/java/chat/immunechat/app/LocalWakeReplies.kt') `
    (Join-Path $here 'LocalWakeRepliesTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp $classpath 'chat.immunechat.app.LocalWakeRepliesTestKt'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }


& $kotlinc -nowarn -d $testOut `
    (Join-Path $root 'ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BleRadioGate.kt') `
    (Join-Path $here 'BleRadioGateTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp $classpath 'chat.immunechat.blemesh.BleRadioGateTestKt'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }


& $kotlinc -nowarn -d $testOut `
    (Join-Path $root 'android/app/src/main/java/chat/immunechat/app/ReceivedFileStorage.kt') `
    (Join-Path $here 'ReceivedFileStorageTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp "$testOut;$stdlib" chat.immunechat.app.ReceivedFileStorageTestKt
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $kotlinc -nowarn -d $testOut `
    (Join-Path $root 'ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BleWakeBatch.kt') `
    (Join-Path $here 'BleWakeBatchTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp "$testOut;$stdlib" chat.immunechat.blemesh.BleWakeBatchTestKt
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $kotlinc -nowarn -d $testOut `
    (Join-Path $root 'ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BleDiscoveryCandidates.kt') `
    (Join-Path $here 'BleDiscoveryCandidatesTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp "$testOut;$stdlib" chat.immunechat.blemesh.BleDiscoveryCandidatesTestKt
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $kotlinc -nowarn -d $testOut `
    (Join-Path $root 'ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BridgeEventGate.kt') `
    (Join-Path $here 'BridgeEventGateTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp "$testOut;$stdlib" chat.immunechat.blemesh.BridgeEventGateTestKt
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $kotlinc -nowarn -d $testOut `
    (Join-Path $root 'android/app/src/main/java/chat/immunechat/app/LocalReceipt.kt') `
    (Join-Path $here 'LocalReceiptTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp "$testOut;$stdlib" chat.immunechat.app.LocalReceiptTestKt
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $kotlinc -nowarn -d $testOut `
    (Join-Path $root 'ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/NotificationWatch.kt') `
    (Join-Path $here 'NotificationWatchTest.kt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java -cp "$testOut;$stdlib" chat.immunechat.blemesh.NotificationWatchTestKt
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
