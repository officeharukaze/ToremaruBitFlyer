<?php
// Toremaru Remote SQLite Sync & Backup Endpoint (PHP 7.4+ compatible, HMAC-SHA256 authenticated)
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

$dataDir = dirname(dirname(__DIR__)) . '/toremaru_data';
$configFile = $dataDir . '/config.json';

if (!file_exists($configFile)) {
    http_response_code(503);
    echo json_encode(['ok' => false, 'error' => 'Server not configured']);
    exit;
}

$config = json_decode(file_get_contents($configFile), true);
$secret = isset($config['sync_secret']) ? $config['sync_secret'] : '';
if (!$secret) {
    http_response_code(503);
    echo json_encode(['ok' => false, 'error' => 'Missing sync secret']);
    exit;
}

$tsHeader = isset($_SERVER['HTTP_X_TOREMARU_TIMESTAMP']) ? $_SERVER['HTTP_X_TOREMARU_TIMESTAMP'] : '';
$sigHeader = isset($_SERVER['HTTP_X_TOREMARU_SIGNATURE']) ? $_SERVER['HTTP_X_TOREMARU_SIGNATURE'] : '';

if (!$tsHeader || !$sigHeader || abs(time() * 1000 - floatval($tsHeader)) > 300000) {
    http_response_code(401);
    echo json_encode(['ok' => false, 'error' => 'Invalid or expired timestamp']);
    exit;
}

$rawBody = file_get_contents('php://input');
$method = $_SERVER['REQUEST_METHOD'];
$expectedSig = hash_hmac('sha256', $tsHeader . '.' . $method . '.' . $rawBody, $secret);

if (!hash_equals($expectedSig, $sigHeader)) {
    http_response_code(403);
    echo json_encode(['ok' => false, 'error' => 'Signature verification failed']);
    exit;
}

$dbPath = $dataDir . '/account_ledger.sqlite';
$pdo = new PDO('sqlite:' . $dbPath);
$pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
$pdo->exec('PRAGMA journal_mode = WAL;');

$pdo->exec("
    CREATE TABLE IF NOT EXISTS system_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS strategy_accounts (
        strategy_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        initial_capital REAL NOT NULL,
        equity_jpy REAL NOT NULL,
        cash_jpy REAL NOT NULL,
        total_net_pnl_jpy REAL NOT NULL,
        total_return_pct REAL NOT NULL,
        win_rate_pct REAL NOT NULL,
        total_trades INTEGER NOT NULL,
        winning_trades INTEGER NOT NULL,
        total_fees_jpy REAL NOT NULL,
        drawdown_pct REAL NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS positions (
        strategy_id TEXT NOT NULL,
        product_code TEXT NOT NULL,
        size REAL NOT NULL,
        avg_entry_price REAL NOT NULL,
        invested_jpy REAL NOT NULL,
        entry_fee_jpy REAL NOT NULL,
        highest_price REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit REAL NOT NULL,
        trailing_atr_mult REAL NOT NULL DEFAULT 0,
        partial_tp_price REAL NOT NULL DEFAULT 0,
        partial_tp_ratio REAL NOT NULL DEFAULT 0,
        partial_done INTEGER NOT NULL DEFAULT 0,
        breakeven_trigger_price REAL NOT NULL DEFAULT 0,
        unrealized_net_pnl_jpy REAL NOT NULL DEFAULT 0,
        entry_reason TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        PRIMARY KEY (strategy_id, product_code)
    );
    CREATE TABLE IF NOT EXISTS trades (
        id INTEGER PRIMARY KEY,
        strategy_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        product_code TEXT NOT NULL,
        side TEXT NOT NULL,
        order_type TEXT NOT NULL,
        price REAL NOT NULL,
        size REAL NOT NULL,
        notional_jpy REAL NOT NULL,
        fee_jpy REAL NOT NULL,
        gross_pnl_jpy REAL NOT NULL,
        net_pnl_jpy REAL NOT NULL,
        net_return_pct REAL NOT NULL,
        hold_minutes REAL NOT NULL,
        reason TEXT NOT NULL,
        executed_at INTEGER NOT NULL
    );
");

// Handle authenticated GET restore pull
if ($method === 'GET') {
    $accounts = $pdo->query("SELECT * FROM strategy_accounts")->fetchAll(PDO::FETCH_ASSOC);
    $positions = $pdo->query("SELECT * FROM positions")->fetchAll(PDO::FETCH_ASSOC);
    $trades = $pdo->query("SELECT * FROM trades ORDER BY id ASC")->fetchAll(PDO::FETCH_ASSOC);
    $cfgRow = $pdo->query("SELECT value FROM system_kv WHERE key = 'config'")->fetch(PDO::FETCH_ASSOC);
    echo json_encode([
        'ok' => true,
        'config' => $cfgRow ? json_decode($cfgRow['value'], true) : null,
        'accounts' => $accounts,
        'positions' => $positions,
        'trades' => $trades
    ]);
    exit;
}

if ($method !== 'POST') {
    http_response_code(405);
    echo json_encode(['ok' => false, 'error' => 'Method not allowed']);
    exit;
}

$payload = json_decode($rawBody, true);
if (!is_array($payload)) {
    http_response_code(400);
    echo json_encode(['ok' => false, 'error' => 'Invalid JSON']);
    exit;
}

$nowMs = round(microtime(true) * 1000);
$payload['sakuraReceivedAt'] = $nowMs;

// 1. Save atomic JSON snapshot for fast mobile dashboard rendering
$tmpSnap = $dataDir . '/latest_snapshot.json.tmp';
file_put_contents($tmpSnap, json_encode($payload, JSON_UNESCAPED_UNICODE));
rename($tmpSnap, $dataDir . '/latest_snapshot.json');

// 2. Sync relational data into remote SQLite database
$pdo->beginTransaction();
try {
    if (isset($payload['config'])) {
        $stmtKv = $pdo->prepare("INSERT OR REPLACE INTO system_kv (key, value, updated_at) VALUES ('config', ?, ?)");
        $stmtKv->execute([json_encode($payload['config'], JSON_UNESCAPED_UNICODE), $nowMs]);
    }

    if (isset($payload['strategies']) && is_array($payload['strategies'])) {
        $pdo->exec("DELETE FROM positions");
        $stmtAcc = $pdo->prepare("
            INSERT OR REPLACE INTO strategy_accounts (
                strategy_id, name, is_primary, enabled, initial_capital,
                equity_jpy, cash_jpy, total_net_pnl_jpy, total_return_pct,
                win_rate_pct, total_trades, winning_trades, total_fees_jpy, drawdown_pct, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ");
        $stmtPos = $pdo->prepare("
            INSERT OR REPLACE INTO positions (
                strategy_id, product_code, size, avg_entry_price, invested_jpy, entry_fee_jpy,
                highest_price, stop_loss, take_profit, trailing_atr_mult,
                partial_tp_price, partial_tp_ratio, partial_done, breakeven_trigger_price,
                unrealized_net_pnl_jpy, entry_reason, opened_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ");

        foreach ($payload['strategies'] as $s) {
            $stmtAcc->execute([
                $s['strategyId'],
                $s['name'],
                !empty($s['isPrimary']) ? 1 : 0,
                !empty($s['enabled']) ? 1 : 0,
                floatval($s['initialCapitalJpy']),
                floatval($s['equityJpy']),
                floatval($s['cashJpy']),
                floatval($s['totalNetPnlJpy']),
                floatval($s['totalReturnPct']),
                floatval($s['winRatePct']),
                intval($s['totalTrades']),
                intval($s['winningTrades']),
                floatval($s['totalFeesJpy']),
                floatval($s['drawdownPct']),
                $nowMs
            ]);

            if (!empty($s['positions']) && is_array($s['positions'])) {
                foreach ($s['positions'] as $p) {
                    $stmtPos->execute([
                        $s['strategyId'],
                        $p['product_code'],
                        floatval($p['size']),
                        floatval($p['avg_entry_price']),
                        floatval($p['invested_jpy']),
                        floatval($p['entry_fee_jpy']),
                        floatval($p['highest_price']),
                        floatval($p['stop_loss']),
                        floatval($p['take_profit']),
                        floatval(isset($p['trailing_atr_mult']) ? $p['trailing_atr_mult'] : 0),
                        floatval(isset($p['partial_tp_price']) ? $p['partial_tp_price'] : 0),
                        floatval(isset($p['partial_tp_ratio']) ? $p['partial_tp_ratio'] : 0),
                        intval(isset($p['partial_done']) ? $p['partial_done'] : 0),
                        floatval(isset($p['breakeven_trigger_price']) ? $p['breakeven_trigger_price'] : 0),
                        floatval(isset($p['unrealizedNetPnlJpy']) ? $p['unrealizedNetPnlJpy'] : 0),
                        isset($p['entry_reason']) ? $p['entry_reason'] : '',
                        intval($p['opened_at'])
                    ]);
                }
            }
        }
    }

    if (isset($payload['selfHealStats']['rolledBackTradeIds']) && is_array($payload['selfHealStats']['rolledBackTradeIds'])) {
        $stmtDel = $pdo->prepare("DELETE FROM trades WHERE id = ?");
        foreach ($payload['selfHealStats']['rolledBackTradeIds'] as $delId) {
            $stmtDel->execute([intval($delId)]);
        }
    }

    if (isset($payload['recentTrades']) && is_array($payload['recentTrades'])) {
        $stmtTr = $pdo->prepare("
            INSERT OR REPLACE INTO trades (
                id, strategy_id, mode, product_code, side, order_type,
                price, size, notional_jpy, fee_jpy, gross_pnl_jpy,
                net_pnl_jpy, net_return_pct, hold_minutes, reason, executed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ");
        foreach ($payload['recentTrades'] as $t) {
            $stmtTr->execute([
                intval($t['id']),
                $t['strategy_id'],
                $t['mode'],
                $t['product_code'],
                $t['side'],
                $t['order_type'],
                floatval($t['price']),
                floatval($t['size']),
                floatval($t['notional_jpy']),
                floatval($t['fee_jpy']),
                floatval($t['gross_pnl_jpy']),
                floatval($t['net_pnl_jpy']),
                floatval($t['net_return_pct']),
                floatval($t['hold_minutes']),
                isset($t['reason']) ? $t['reason'] : '',
                intval($t['executed_at'])
            ]);
        }
    }

    $pdo->commit();
} catch (Exception $e) {
    $pdo->rollBack();
    http_response_code(500);
    echo json_encode(['ok' => false, 'error' => $e->getMessage()]);
    exit;
}

echo json_encode(['ok' => true, 'syncedAt' => $nowMs]);
