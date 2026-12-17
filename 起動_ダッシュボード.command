#!/bin/zsh
cd "$(dirname "$0")"
echo "bitFlyer 現物4銘柄 自動売買システム（24時間常駐・自動復旧ウォッチドッグ）を起動しています..."
node --no-warnings src/scripts/manage_service.js start
open "http://localhost:3456"
echo "✓ バックグラウンド常駐で稼働開始しました（このターミナルウィンドウを閉じても自動売買は止まりません）。"
