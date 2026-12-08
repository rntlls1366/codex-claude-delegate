import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function chatTitle(chatId) {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const index = path.join(codexHome, 'session_index.jsonl');
  try {
    if (fs.statSync(index).size > 4 * 1024 * 1024) return null;
    for (const line of fs.readFileSync(index, 'utf8').split(/\r?\n/).reverse()) {
      if (!line.includes(chatId)) continue;
      const entry = JSON.parse(line);
      if (entry.id === chatId && typeof entry.thread_name === 'string') {
        return entry.thread_name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 160) || null;
      }
    }
  } catch { /* A missing or changing index still leaves the chat ID available. */ }
  return null;
}

function startViewer(directory) {
  const executable = fileURLToPath(new URL('./activity-window.exe', import.meta.url));
  const viewer = spawn(executable, [directory], {
    detached: true, stdio: 'ignore',
    env: { ...process.env, CLAUDE_DELEGATE_NODE: process.execPath },
  });
  viewer.once('error', () => console.error('Claude activity window could not be started'));
  viewer.unref();
}

function beginActivity(count) {
  const chatId = process.env.CODEX_THREAD_ID;
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(chatId ?? '')) return;

  const directory = path.join(process.env.LOCALAPPDATA, 'ClaudeDelegate', 'activity');
  const file = path.join(directory, `run-${randomUUID()}.json`);
  const temporary = `${file}.tmp`;
  const state = { chatId, title: chatTitle(chatId), running: 0, queued: count };
  fs.mkdirSync(directory, { recursive: true });
  function publish() {
    fs.writeFileSync(temporary, JSON.stringify(state));
    fs.renameSync(temporary, file);
  }
  function refresh() {
    try { publish(); } catch { /* Presentation must never interrupt delegation. */ }
  }

  publish();
  try { startViewer(directory); } catch { console.error('Claude activity window could not be started'); }
  // A detached window discards records whose writer stopped renewing the file.
  const heartbeat = setInterval(refresh, 2000).unref();
  return {
    skip(count) {
      state.queued -= count;
      refresh();
    },
    task() {
      let started = false;
      return {
        spawned(child) {
          started = true;
          state.queued -= 1;
          state.running += 1;
          refresh();
          child.once('close', () => {
            state.running -= 1;
            refresh();
          });
        },
        finish() {
          if (!started) {
            state.queued -= 1;
            refresh();
          }
        },
      };
    },
    close() {
      clearInterval(heartbeat);
      for (const entry of [file, temporary]) {
        try { fs.unlinkSync(entry); } catch { /* The viewer also expires orphaned records. */ }
      }
    },
  };
}

export async function withActivity(count, operation) {
  let activity;
  try { activity = beginActivity(count); } catch { console.error('Claude activity state could not be opened'); }
  try {
    return await operation(activity);
  } finally {
    activity?.close();
  }
}
