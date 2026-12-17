#!/bin/zsh
cd "$(dirname "$0")"
echo "=========================================================="
echo " bitFlyer 自動売買エンジン — macOS 24時間常駐・自動復旧サービス登録"
echo " （Antigravityやターミナルを閉じても落ちず、異常終了時も5秒で自動再起動します）"
echo "=========================================================="
node --no-warnings src/scripts/manage_service.js install
sleep 2
open "http://localhost:3456"
