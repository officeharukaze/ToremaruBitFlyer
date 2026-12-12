<?php
session_set_cookie_params([
    'lifetime' => 86400 * 14,
    'path' => '/toremaru/',
    'secure' => true,
    'httponly' => true,
    'samesite' => 'Lax'
]);
session_start();

$dataDir = dirname(dirname(__DIR__)) . '/toremaru_data';
$configFile = $dataDir . '/config.json';
$snapFile = $dataDir . '/latest_snapshot.json';
$config = file_exists($configFile) ? json_decode(file_get_contents($configFile), true) : [];

if (isset($_GET['logout'])) {
    $_SESSION = [];
    session_destroy();
    header('Location: /toremaru/');
    exit;
}

$loginError = '';
if ($_SERVER['REQUEST_METHOD'] === 'POST' && isset($_POST['password'])) {
    $salt = isset($config['salt']) ? $config['salt'] : '';
    $expectedHash = isset($config['password_hash']) ? $config['password_hash'] : '';
    $inputHash = hash('sha256', $salt . ':' . $_POST['password']);
    if ($expectedHash && hash_equals($expectedHash, $inputHash)) {
        $_SESSION['toremaru_authed'] = true;
        header('Location: /toremaru/');
        exit;
    } else {
        usleep(400000);
        $loginError = 'パスワードが正しくありません';
    }
}

$isAuthed = !empty($_SESSION['toremaru_authed']);

if ($isAuthed && isset($_GET['api']) && $_GET['api'] === 'snapshot') {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    if (file_exists($snapFile)) {
        readfile($snapFile);
    } else {
        echo json_encode(['empty' => true]);
    }
    exit;
}
?>
<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex,nofollow" />
  <title>Toremaru BitFlyer リモート運用モニター</title>
  <style>
    :root { --bg:#0b101b; --card:#121a2b; --border:#23314d; --text:#e2e8f0; --muted:#94a3b8; --green:#22c55e; --red:#ef4444; --blue:#3b82f6; }
    * { box-sizing:border-box; margin:0; padding:0; }
    body { font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif; background:var(--bg); color:var(--text); font-size:14px; line-height:1.5; }
    .login-wrap { max-width:380px; margin:90px auto; background:var(--card); border:1px solid var(--border); border-radius:14px; padding:24px; }
    .login-wrap h1 { font-size:18px; margin-bottom:8px; }
    .login-wrap input { width:100%; padding:10px 12px; border-radius:8px; border:1px solid var(--border); background:#090e17; color:#fff; font-size:15px; margin:12px 0; }
    .btn { background:var(--blue); color:#fff; border:none; padding:10px 16px; border-radius:8px; font-weight:700; cursor:pointer; width:100%; font-size:14px; }
    .topbar { display:flex; justify-content:space-between; align-items:center; padding:12px 16px; background:#0f172a; border-bottom:1px solid var(--border); flex-wrap:wrap; gap:8px; }
    .container { max-width:1240px; margin:0 auto; padding:14px 14px 40px; }
    .badge { padding:4px 10px; border-radius:99px; font-size:11.5px; font-weight:700; }
    .b-ok { background:rgba(34,197,94,0.18); color:#4ade80; }
    .b-warn { background:rgba(245,158,11,0.2); color:#fcd34d; }
    .b-paper { background:rgba(59,130,246,0.2); color:#60a5fa; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:11px; margin-bottom:16px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:13px 15px; margin-bottom:14px; }
    .kpi-lbl { font-size:11.5px; color:var(--muted); }
    .kpi-val { font-size:21px; font-weight:800; margin:3px 0; }
    .plus { color:var(--green); font-weight:700; }
    .minus { color:var(--red); font-weight:700; }
    .tbl-wrap { overflow-x:auto; }
    table { width:100%; border-collapse:collapse; font-size:12.5px; }
    th, td { padding:8px 9px; text-align:left; border-bottom:1px solid #1e293b; white-space:nowrap; }
    th { color:var(--muted); }
    a.logout { color:var(--muted); font-size:12px; text-decoration:none; }
  </style>
</head>
<body>
<?php if (!$isAuthed): ?>
  <div class="login-wrap">
    <h1>🔒 Toremaru リモート運用モニター</h1>
    <p style="color:var(--muted);font-size:12.5px;">bitFlyer 自動売買システム（閲覧専用・APIキー非保持の安全ミラー環境）</p>
    <?php if ($loginError): ?>
      <p style="color:#f87171;font-size:12.5px;margin-top:8px;"><?= htmlspecialchars($loginError) ?></p>
    <?php endif; ?>
    <form method="POST">
      <input type="password" name="password" placeholder="閲覧パスワードを入力" autofocus required />
      <button type="submit" class="btn">ログインして状況を見る</button>
    </form>
  </div>
<?php else: ?>
  <header class="topbar">
    <div>
      <strong>📊 Toremaru BitFlyer リモートモニター</strong>
      <div id="syncTimeText" style="font-size:11.5px;color:var(--muted);">同期データ読込中...</div>
    </div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <span id="aliveBadge" class="badge b-warn">確認中</span>
      <span id="modeBadge" class="badge b-paper">PAPER</span>
      <a href="?logout=1" class="logout">ログアウト</a>
    </div>
  </header>

  <main class="container">
    <div class="grid" id="kpiGrid"></div>

    <div class="card">
      <h3 style="font-size:14px;margin-bottom:10px;">bitFlyer 4銘柄 リアルタイム価格＆地合い</h3>
      <div class="grid" id="marketGrid" style="margin-bottom:0;"></div>
    </div>

    <div class="card">
      <h3 style="font-size:14px;margin-bottom:10px;">現在保有中のポジション（全戦略）</h3>
      <div class="tbl-wrap">
        <table>
          <thead><tr><th>戦略</th><th>銘柄</th><th>数量</th><th>取得単価</th><th>現在Bid</th><th>損切ライン</th><th>純含み損益</th></tr></thead>
          <tbody id="posBody"></tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h3 style="font-size:14px;margin-bottom:10px;">全8戦略 リアルタイム運用ランキング（さくらリモートSQLite同期済み）</h3>
      <div class="tbl-wrap">
        <table>
          <thead><tr><th>順位 / 戦略</th><th>総資産</th><th>純損益</th><th>勝率</th><th>手数料計</th><th>DD</th></tr></thead>
          <tbody id="stratBody"></tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h3 style="font-size:14px;margin-bottom:10px;">直近の約定履歴</h3>
      <div class="tbl-wrap">
        <table>
          <thead><tr><th>日時</th><th>戦略</th><th>銘柄</th><th>売買</th><th>価格</th><th>数量</th><th>純損益</th><th>理由</th></tr></thead>
          <tbody id="tradeBody"></tbody>
        </table>
      </div>
    </div>
  </main>

  <script>
    const fmtJpy = (v) => '¥' + Math.round(Number(v||0)).toLocaleString('ja-JP');
    const fmtSign = (v) => { const n = Math.round(Number(v||0)); return (n>=0?'+':'-') + '¥' + Math.abs(n).toLocaleString('ja-JP'); };
    const fmtPx = (c, v) => (c==='XRP_JPY'||c==='XLM_JPY') ? '¥'+Number(v||0).toFixed(3) : fmtJpy(v);

    async function load() {
      try {
        const d = await fetch('?api=snapshot').then(r => r.json());
        if (d.empty) {
          document.getElementById('syncTimeText').textContent = '初回データ同期待ちです...';
          return;
        }
        const ageSec = Math.max(0, Math.round((Date.now() - (d.sakuraReceivedAt || d.serverTime)) / 1000));
        document.getElementById('syncTimeText').textContent =
          `最終同期: ${new Date(d.sakuraReceivedAt || d.serverTime).toLocaleString('ja-JP')} (${ageSec}秒前)`;

        const alive = document.getElementById('aliveBadge');
        if (ageSec < 180) { alive.textContent = '● エンジン正常稼働中'; alive.className = 'badge b-ok'; }
        else { alive.textContent = `⚠ 最終通信 ${Math.floor(ageSec/60)}分前 (スリープ/停止確認)`; alive.className = 'badge b-warn'; }

        document.getElementById('modeBadge').textContent = d.config?.mode === 'LIVE' ? 'LIVE 本番' : 'PAPER 検証中';

        const pri = (d.strategies||[]).find(s => s.isPrimary) || d.strategies?.[0];
        if (pri) {
          const cls = pri.totalNetPnlJpy >= 0 ? 'plus' : 'minus';
          document.getElementById('kpiGrid').innerHTML = `
            <div class="card" style="margin:0"><div class="kpi-lbl">主力総資産</div><div class="kpi-val">${fmtJpy(pri.equityJpy)}</div><div class="kpi-lbl">${pri.name}</div></div>
            <div class="card" style="margin:0"><div class="kpi-lbl">手数料控除後・純損益</div><div class="kpi-val ${cls}">${fmtSign(pri.totalNetPnlJpy)} (${pri.totalReturnPct>=0?'+':''}${pri.totalReturnPct}%)</div><div class="kpi-lbl">初期資金 ${fmtJpy(pri.initialCapitalJpy)}</div></div>
            <div class="card" style="margin:0"><div class="kpi-lbl">現金余力</div><div class="kpi-val">${fmtJpy(pri.availableCashJpy)}</div><div class="kpi-lbl">勝率 ${pri.winRatePct}% (${pri.winningTrades}/${pri.totalTrades})</div></div>
          `;
        }

        const mGrid = document.getElementById('marketGrid');
        mGrid.innerHTML = ['BTC_JPY','ETH_JPY','XRP_JPY','XLM_JPY'].map(c => {
          const m = d.markets?.[c];
          if (!m) return '';
          const dg = m.diagnostics || {};
          return `<div style="background:#0c1322;border:1px solid #1e293b;border-radius:9px;padding:10px;">
            <div style="display:flex;justify-content:space-between;font-weight:700;"><span>${m.symbol}/JPY</span><span style="font-size:11px;color:#94a3b8">${dg.regime||''}</span></div>
            <div style="font-size:18px;font-weight:800;margin:3px 0;">${fmtPx(c, m.ltp)}</div>
            <div style="font-size:11.5px;color:#94a3b8;">RSI: ${dg.rsi14??'--'} / ADX: ${dg.adx14??'--'} / 順張り準備 ${dg.trendReadiness||0}%</div>
          </div>`;
        }).join('');

        const allPos = [];
        (d.strategies||[]).forEach(s => (s.positions||[]).forEach(p => allPos.push({ sName: s.name, ...p })));
        document.getElementById('posBody').innerHTML = allPos.length === 0
          ? '<tr><td colspan="7" style="color:#94a3b8;text-align:center;padding:14px;">現在保有ポジションなし（キャッシュ待機中）</td></tr>'
          : allPos.map(p => `<tr><td>${p.sName}</td><td><b>${p.product_code}</b></td><td>${p.size}</td><td>${fmtPx(p.product_code, p.avg_entry_price)}</td><td>${fmtPx(p.product_code, p.currentBid)}</td><td>${fmtPx(p.product_code, p.stop_loss)}</td><td class="${p.unrealizedNetPnlJpy>=0?'plus':'minus'}">${fmtSign(p.unrealizedNetPnlJpy)} (${p.unrealizedNetPct}%)</td></tr>`).join('');

        const sorted = [...(d.strategies||[])].sort((a,b) => b.equityJpy - a.equityJpy);
        document.getElementById('stratBody').innerHTML = sorted.map((s,i) =>
          `<tr><td><b>#${i+1} ${s.name}</b> ${s.isPrimary?'⭐':''}</td><td><b>${fmtJpy(s.equityJpy)}</b></td><td class="${s.totalNetPnlJpy>=0?'plus':'minus'}">${fmtSign(s.totalNetPnlJpy)} (${s.totalReturnPct>=0?'+':''}${s.totalReturnPct}%)</td><td>${s.winRatePct}% (${s.winningTrades}/${s.totalTrades})</td><td>${fmtJpy(s.totalFeesJpy)}</td><td>-${s.drawdownPct}%</td></tr>`
        ).join('');

        const trs = (d.recentTrades||[]).slice(0, 25);
        document.getElementById('tradeBody').innerHTML = trs.length === 0
          ? '<tr><td colspan="8" style="color:#94a3b8;text-align:center;padding:14px;">まだ約定履歴はありません</td></tr>'
          : trs.map(t => `<tr><td>${new Date(t.executed_at).toLocaleString('ja-JP')}</td><td>${t.strategy_id}</td><td><b>${t.product_code}</b></td><td class="${t.side==='BUY'?'plus':'minus'}">${t.side}</td><td>${fmtPx(t.product_code, t.price)}</td><td>${t.size}</td><td class="${t.net_pnl_jpy>=0?'plus':'minus'}">${t.side==='SELL'?fmtSign(t.net_pnl_jpy):'-'}</td><td>${t.reason}</td></tr>`).join('');
      } catch (e) { console.error(e); }
    }
    load();
    setInterval(load, 15000);
  </script>
<?php endif; ?>
</body>
</html>
