# MeshProtocol の純ロジック単体テストを実行する (Windows / PowerShell)
#
# Gradle も Android SDK も エミュレータも不要。JVM だけで動きます。
# 初回のみ Kotlin コンパイラ (約86MB) を自動ダウンロードします。
#
# 使い方: リポジトリのルートで
#   powershell -ExecutionPolicy Bypass -File tests\kotlin\run.ps1

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Resolve-Path (Join-Path $here "..\..")
$work = Join-Path $here ".work"
$kotlinVersion = "2.1.0"

# --- Kotlin コンパイラの用意 ---
$kotlinc = Join-Path $work "kotlinc\bin\kotlinc.bat"
if (-not (Test-Path $kotlinc)) {
    Write-Host "Kotlin コンパイラを取得しています (初回のみ)..."
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    $zip = Join-Path $work "kotlin-compiler.zip"
    Invoke-WebRequest -Uri "https://github.com/JetBrains/kotlin/releases/download/v$kotlinVersion/kotlin-compiler-$kotlinVersion.zip" -OutFile $zip
    Expand-Archive -Path $zip -DestinationPath $work -Force
    Remove-Item $zip
}

# --- プラグインのソース位置 ---
$src = Join-Path $root "ble-mesh-plugin\android\src\main\java\chat\immunechat\blemesh"
if (-not (Test-Path $src)) {
    Write-Host "MeshProtocol.kt が見つかりません。パスを確認してください: $src" -ForegroundColor Red
    Write-Host "run.ps1 の `$src を実際の場所に書き換えてください。" -ForegroundColor Yellow
    exit 1
}

$shimOut = Join-Path $work "shimout"
$testOut = Join-Path $work "testout"
$stdlib  = Join-Path $work "kotlinc\lib\kotlin-stdlib.jar"

Write-Host "シムをコンパイル中..."
& $kotlinc -nowarn -d $shimOut (Join-Path $here "shim\AndroidShim.kt") (Join-Path $here "shim\JsonShim.kt")
if ($LASTEXITCODE -ne 0) { exit 1 }

Write-Host "MeshProtocol とテストをコンパイル中..."
& $kotlinc -classpath $shimOut -nowarn -d $testOut (Join-Path $src "MeshProtocol.kt") (Join-Path $here "MeshProtocolTest.kt") (Join-Path $here "shim\CapacitorShim.kt")
if ($LASTEXITCODE -ne 0) { exit 1 }

Write-Host "実行:"
& java "-Dfile.encoding=UTF-8" "-Dstdout.encoding=UTF-8" -cp "$shimOut;$testOut;$stdlib" chat.immunechat.blemesh.MeshProtocolTestKt
exit $LASTEXITCODE
