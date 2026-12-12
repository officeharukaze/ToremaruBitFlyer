import { SakuraRemoteSync } from '../remote/sakura_sync.js';

async function main() {
  console.log('さくらサーバ上のリモートSQLite (account_ledger.sqlite) から口座・取引履歴を復元中...');
  const res = await SakuraRemoteSync.restoreFromRemote();
  console.log('復元完了:', res);
}

main().catch((err) => {
  console.error('復元エラー:', err.message);
  process.exit(1);
});
