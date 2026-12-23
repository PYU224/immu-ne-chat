#!/usr/bin/env bash
# MeshProtocol の純ロジック単体テストを実行する (Linux / macOS / GitHub Actions)
#
# Gradle、Android SDK、エミュレータは不要。JVMだけで動きます。
# 初回のみKotlinコンパイラを自動ダウンロードします。

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../.." && pwd)"
work_dir="$script_dir/.work"
kotlin_version="2.1.0"
kotlin_home="$work_dir/kotlinc"
kotlinc="$kotlin_home/bin/kotlinc"

if [[ ! -x "$kotlinc" ]]; then
  echo "Kotlin compilerを取得しています (初回のみ)..."
  mkdir -p "$work_dir"
  archive="$work_dir/kotlin-compiler.zip"
  curl --fail --location --retry 3 \
    "https://github.com/JetBrains/kotlin/releases/download/v${kotlin_version}/kotlin-compiler-${kotlin_version}.zip" \
    --output "$archive"
  unzip -q -o "$archive" -d "$work_dir"
  rm -f -- "$archive"
fi

mesh_protocol="$repo_root/ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/MeshProtocol.kt"
if [[ ! -f "$mesh_protocol" ]]; then
  echo "MeshProtocol.ktが見つかりません: $mesh_protocol" >&2
  exit 1
fi

shim_out="$work_dir/shimout"
test_out="$work_dir/testout"
stdlib="$kotlin_home/lib/kotlin-stdlib.jar"

rm -rf -- "$shim_out" "$test_out"
mkdir -p "$shim_out" "$test_out"

echo "shimをコンパイル中..."
"$kotlinc" -nowarn -d "$shim_out" \
  "$script_dir/shim/AndroidShim.kt" \
  "$script_dir/shim/JsonShim.kt"

echo "MeshProtocolとテストをコンパイル中..."
"$kotlinc" -classpath "$shim_out" -nowarn -d "$test_out" \
  "$mesh_protocol" \
  "$script_dir/MeshProtocolTest.kt" \
  "$script_dir/shim/CapacitorShim.kt"

echo "実行:"
java -Dfile.encoding=UTF-8 -Dstdout.encoding=UTF-8 \
  -cp "$shim_out:$test_out:$stdlib" \
  chat.immunechat.blemesh.MeshProtocolTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/AttachmentTerminals.kt" \
  "$script_dir/AttachmentTerminalsTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.AttachmentTerminalsTestKt


"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BleScanOwnership.kt" \
  "$script_dir/BleScanOwnershipTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.blemesh.BleScanOwnershipTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/LocalCipher.kt" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/LocalReadyFrame.kt" \
  "$script_dir/LocalReadyFrameTest.kt" \
  "$script_dir/LocalCipherTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.LocalCipherTestKt
java -cp "$test_out:$stdlib" chat.immunechat.app.LocalReadyFrameTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/LocalOfferPolicy.kt" \
  "$script_dir/LocalOfferPolicyTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.LocalOfferPolicyTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/AwareOperation.kt" \
  "$repo_root/ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BleScanRefresh.kt" \
  "$script_dir/LocalRecoveryTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.LocalRecoveryTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BleConnectionProbe.kt" \
  "$script_dir/BleConnectionProbeTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.blemesh.BleConnectionProbeTestKt


"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/LocalReadyGate.kt" \
  "$script_dir/LocalReadyGateTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.LocalReadyGateTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/FileHandshakeAssist.kt" \
  "$script_dir/FileHandshakeAssistTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.FileHandshakeAssistTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/AttachmentTerminals.kt" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/LocalCancellation.kt" \
  "$script_dir/LocalCancellationTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.LocalCancellationTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/BleConsentResponder.kt" \
  "$script_dir/BleConsentResponderTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.BleConsentResponderTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BleRecoveryPolicy.kt" \
  "$script_dir/BleRecoveryPolicyTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.blemesh.BleRecoveryPolicyTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/NanRecovery.kt" \
  "$script_dir/NanRecoveryTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.NanRecoveryTestKt


"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/NanMetadataRecovery.kt" \
  "$script_dir/NanMetadataRecoveryTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.NanMetadataRecoveryTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/AwareSessionOwner.kt" \
  "$script_dir/AwareSessionOwnerTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.AwareSessionOwnerTestKt


"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/LocalSendQueue.kt" \
  "$script_dir/LocalSendQueueTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.LocalSendQueueTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BleWakePolicy.kt" \
  "$script_dir/BleWakePolicyTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.blemesh.BleWakePolicyTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/AttachmentStartGate.kt" \
  "$script_dir/AttachmentStartGateTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.AttachmentStartGateTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/LocalWakeReplies.kt" \
  "$script_dir/LocalWakeRepliesTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.LocalWakeRepliesTestKt


"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BleRadioGate.kt" \
  "$script_dir/BleRadioGateTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.blemesh.BleRadioGateTestKt


"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/ReceivedFileStorage.kt" \
  "$script_dir/ReceivedFileStorageTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.ReceivedFileStorageTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BleWakeBatch.kt" \
  "$script_dir/BleWakeBatchTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.blemesh.BleWakeBatchTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BleDiscoveryCandidates.kt" \
  "$script_dir/BleDiscoveryCandidatesTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.blemesh.BleDiscoveryCandidatesTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/BridgeEventGate.kt" \
  "$script_dir/BridgeEventGateTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.blemesh.BridgeEventGateTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/android/app/src/main/java/chat/immunechat/app/LocalReceipt.kt" \
  "$script_dir/LocalReceiptTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.app.LocalReceiptTestKt

"$kotlinc" -nowarn -d "$test_out" \
  "$repo_root/ble-mesh-plugin/android/src/main/java/chat/immunechat/blemesh/NotificationWatch.kt" \
  "$script_dir/NotificationWatchTest.kt"
java -cp "$test_out:$stdlib" chat.immunechat.blemesh.NotificationWatchTestKt
