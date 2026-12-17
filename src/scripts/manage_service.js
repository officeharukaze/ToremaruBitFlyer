import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const LABEL = 'com.toremaru.bitflyer';
const PROJECT_DIR = process.cwd();
const DATA_DIR = path.join(PROJECT_DIR, 'data');
const LOG_DIR = path.join(PROJECT_DIR, 'logs');
const WATCHDOG_PID_FILE = path.join(DATA_DIR, 'watchdog.pid');
const ENGINE_PID_FILE = path.join(DATA_DIR, 'engine.pid');
const DAEMON_LOG_FILE = path.join(LOG_DIR, 'daemon.log');
const PLIST_PATH = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const UID = process.getuid();

function runSafe(bin, args) {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return '';
  }
}

function isPidAlive(pid) {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPid(filePath) {
  try {
    if (!fs.existsSync(filePath)) return 0;
    return Number(fs.readFileSync(filePath, 'utf8').trim()) || 0;
  } catch {
    return 0;
  }
}

function cleanupLegacyLaunchAgent() {
  if (fs.existsSync(PLIST_PATH)) {
    runSafe('/bin/launchctl', ['bootout', `gui/${UID}/${LABEL}`]);
    runSafe('/bin/launchctl', ['unload', PLIST_PATH]);
    try {
      fs.unlinkSync(PLIST_PATH);
    } catch {}
  }
}

function stopExistingProcesses() {
  cleanupLegacyLaunchAgent();

  const wPid = readPid(WATCHDOG_PID_FILE);
  if (isPidAlive(wPid)) {
    try {
      process.kill(wPid, 'SIGTERM');
    } catch {}
  }
  const ePid = readPid(ENGINE_PID_FILE);
  if (isPidAlive(ePid)) {
    try {
      process.kill(ePid, 'SIGTERM');
    } catch {}
  }
  runSafe('/usr/bin/pkill', ['-f', 'node.*src/scripts/watchdog_runner\\.js']);
  runSafe('/usr/bin/pkill', ['-f', 'node.*src/index\\.js']);

  for (const f of [WATCHDOG_PID_FILE, ENGINE_PID_FILE]) {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch {}
  }
}

const action = process.argv[2] || 'status';

if (action === 'install' || action === 'start' || action === 'restart') {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });

  if (action === 'start') {
    const existingW = readPid(WATCHDOG_PID_FILE);
    const existingE = readPid(ENGINE_PID_FILE);
    if (isPidAlive(existingW) && isPidAlive(existingE)) {
      console.log(`● 既にバックグラウンド常駐監視デーモンが稼働中です (Watchdog PID: ${existingW}, Engine PID: ${existingE})`);
      process.exit(0);
    }
  }

  stopExistingProcesses();

  // Wait briefly for port 3456 release
  await new Promise((r) => setTimeout(r, 800));

  const logFd = fs.openSync(DAEMON_LOG_FILE, 'w');
  const runnerPath = path.join(PROJECT_DIR, 'src', 'scripts', 'watchdog_runner.js');

  // Spawn detached session via caffeinate -i so closing Antigravity or Terminal NEVER terminates the trading engine!
  const child = spawn('/usr/bin/caffeinate', ['-i', process.execPath, '--no-warnings', runnerPath], {
    cwd: PROJECT_DIR,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, NODE_ENV: 'production' }
  });
  child.unref();
  fs.closeSync(logFd);

  await new Promise((r) => setTimeout(r, 2500));
  const wPid = readPid(WATCHDOG_PID_FILE);
  const ePid = readPid(ENGINE_PID_FILE);
  console.log(`✓ 24時間常駐・自動復旧バックグラウンドデーモンを起動しました`);
  console.log(`  Watchdog PID: ${wPid || child.pid} / Engine PID: ${ePid || '初期化中'}`);
  console.log(`  ログファイル : ${DAEMON_LOG_FILE}`);
  console.log(`  ※Antigravityやターミナルを閉じても独立プロセスとして稼働し続け、万一クラッシュしても3秒後に自動復旧します。`);
} else if (action === 'uninstall' || action === 'stop') {
  stopExistingProcesses();
  console.log('✓ 常駐自動復旧デーモンおよび自動売買エンジンを安全に停止しました');
} else {
  const wPid = readPid(WATCHDOG_PID_FILE);
  const ePid = readPid(ENGINE_PID_FILE);
  const wAlive = isPidAlive(wPid);
  const eAlive = isPidAlive(ePid);
  if (wAlive || eAlive) {
    console.log(`● 常駐デーモン稼働中 (Watchdog PID: ${wPid} [${wAlive ? 'OK' : 'DOWN'}], Engine PID: ${ePid} [${eAlive ? 'OK' : 'STARTING'}])`);
  } else {
    console.log('○ 常駐デーモン停止中');
  }
}
