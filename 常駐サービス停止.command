#!/bin/zsh
cd "$(dirname "$0")"
echo "bitFlyer 自動売買エンジンの常駐自動復旧サービスを停止・解除しています..."
node --no-warnings src/scripts/manage_service.js uninstall
