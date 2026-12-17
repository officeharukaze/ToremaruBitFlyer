import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const PROJECT_DIR = process.cwd();
const DATA_DIR = path.join(PROJECT_DIR, 'data');
const WATCHDOG_PID_FILE = path.join(DATA_DIR, 'watchdog.pid');
const ENGINE_PID_FILE = path.join(DATA_DIR, 'engine.pid');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.writeFileSync(WATCHDOG_PID_FILE, String(process.pid), 'utf8');

let stopping = false;
let currentChild = null;

// Ignore SIGHUP so closing Terminal or parent IDE session never kills the watchdog
process.on('SIGHUP', () => {});

function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log(`[Watchdog ${new Date().toISOString()}] 停止シグナルを受信しました。エンジンを安全に終了します...`);
  if (currentChild) {
    try {
      currentChild.kill('SIGTERM');
    } catch {}
  }
  for (const f of [WATCHDOG_PID_FILE, ENGINE_PID_FILE]) {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch {}
  }
  setTimeout(() => process.exit(0), 1200);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

async function superviseLoop() {
  console.log(`[Watchdog ${new Date().toISOString()}] 24時間自動復旧スーパーバイザー起動 (PID: ${process.pid})`);
  while (!stopping) {
    await new Promise((resolve) => {
      const child = spawn(process.execPath, ['--no-warnings', path.join(PROJECT_DIR, 'src', 'index.js')], {
        cwd: PROJECT_DIR,
        stdio: 'inherit',
        env: process.env
      });
      currentChild = child;
      fs.writeFileSync(ENGINE_PID_FILE, String(child.pid), 'utf8');

      child.on('exit', (code, signal) => {
        currentChild = null;
        if (!stopping) {
          console.error(`[Watchdog ${new Date().toISOString()}] エンジンが終了しました (code=${code}, signal=${signal}) ➔ 3秒後に自動再起動します`);
        }
        resolve();
      });
    });

    if (!stopping) {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

superviseLoop();
