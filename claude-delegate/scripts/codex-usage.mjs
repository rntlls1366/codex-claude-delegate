import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

function findCodex() {
  const windows = process.platform === 'win32';
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir));
  const candidates = dirs.map(dir => path.join(dir, windows ? 'codex.exe' : 'codex'));
  if (windows && process.env.APPDATA) {
    const arch = process.arch;
    const target = arch === 'arm64' ? 'aarch64' : 'x86_64';
    const vendor = path.join(process.env.APPDATA, 'npm/node_modules/@openai/codex/node_modules',
      '@openai', 'codex-win32-' + arch, 'vendor', target + '-pc-windows-msvc');
    candidates.push(path.join(vendor, 'bin/codex.exe'), path.join(vendor, 'codex/codex.exe'));
  }
  const command = candidates.find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!command) throw new Error('Codex CLI를 찾을 수 없습니다.');
  return command;
}

export function codexGauge(result) {
  const bucket = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (bucket?.limitId && bucket.limitId !== 'codex') throw new Error('Codex 한도 정보가 없습니다.');
  const window = [bucket?.primary, bucket?.secondary].find(item => item?.windowDurationMins === 300)
    ?? bucket?.primary ?? bucket?.secondary;
  const used = window?.usedPercent;
  if (!Number.isFinite(used) || used < 0 || used > 100) throw new Error('Codex 사용률을 조회할 수 없습니다.');
  return {
    usedPercentage: used,
    windowMinutes: window.windowDurationMins ?? null,
    resetAt: Number.isSafeInteger(window.resetsAt) && window.resetsAt > 0 && window.resetsAt <= 253402300799
      ? window.resetsAt : null,
  };
}

export function readCodexUsage(command = findCodex(), prefix = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, 'app-server', '--listen', 'stdio://'], {
      cwd: os.tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = readline.createInterface({ input: child.stdout });
    const timeout = setTimeout(() => finish(new Error('Codex 사용량 조회 시간이 초과되었습니다.')), 30000);
    let done = false;
    function finish(error, result) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      lines.close();
      child.stdin.end();
      if (error) child.kill();
      else {
        const shutdown = setTimeout(() => child.kill(), 1500).unref();
        child.once('close', () => clearTimeout(shutdown));
      }
      if (error) reject(error);
      else resolve(result);
    }
    const send = message => child.stdin.write(JSON.stringify(message) + '\n');
    child.on('error', error => finish(error));
    child.stdin.on('error', error => finish(error));
    child.on('close', () => finish(new Error('Codex 조회가 응답 없이 종료되었습니다.')));
    lines.on('line', line => {
      try {
        const message = JSON.parse(line);
        if (message.id !== 1 && message.id !== 2) return;
        if (message.error) throw new Error('Codex 계정의 사용량 조회에 실패했습니다.');
        if (message.id === 1) {
          send({ method: 'initialized', params: {} });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else finish(null, codexGauge(message.result));
      } catch (error) { finish(error); }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'claude_delegate_tray', version: '1' } } });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await readCodexUsage())); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
