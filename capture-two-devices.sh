#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 SERIAL_A SERIAL_B" >&2
  exit 2
fi

serial_a="$1"
serial_b="$2"
output_dir="./immunechat-logcat"
stamp="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$output_dir"

adb -s "$serial_a" logcat -v threadtime > "$output_dir/device-A-$stamp.log" 2>&1 &
pid_a=$!
adb -s "$serial_b" logcat -v threadtime > "$output_dir/device-B-$stamp.log" 2>&1 &
pid_b=$!

cleanup() {
  kill "$pid_a" "$pid_b" 2>/dev/null || true
  wait "$pid_a" "$pid_b" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "A: $serial_a -> $output_dir/device-A-$stamp.log"
echo "B: $serial_b -> $output_dir/device-B-$stamp.log"
read -r -p "再現テストが終わったら Enter で停止: "
