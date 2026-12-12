#!/bin/zsh
cd "$(dirname "$0")"
echo "bitFlyer 現物4銘柄 自動売買システム＆ダッシュボードを起動しています（稼働中はMac自動スリープを防止します）..."
(sleep 2 && open "http://localhost:3456") &
caffeinate -i node --no-warnings src/index.js
