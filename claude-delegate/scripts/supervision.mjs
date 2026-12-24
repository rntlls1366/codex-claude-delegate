import { activitySummary } from './activity-monitor.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
export const idleMs = 5 * 60_000;
const complete = status => ['success', 'pending_verification', 'verified'].includes(status);
const index = id => path.join(process.env.LOCALAPPDATA, 'ClaudeDelegate', 'activity', 'job-' + id + '.json');

function atomic(file, state) {
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code !== 'ESRCH'; }
}

export function classify(output, response, decision) {
  if (output.failure === 'cancelled') return 'cancelled';
  if (decision) return decision.kind;
  const code = Number(response?.api_error_status);
  const msg = [output.stderr, response?.result, response?.error?.message, response?.errors].join(' ');
  if ([401,403].includes(code) || /not logged in|authentication failed|invalid api key|subscription login/i.test(msg)) return 'auth';
  if (output.signal || output.failure) return 'process';
  if ([502,503,504,529].includes(code)) return 'service';
  if (code) return 'api';
  if (/\b(ECONNRESET|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ENETUNREACH)\b/.test(msg)) return 'network';
  return output.code ? 'process' : 'invalid_response';
}

export function current(directory) {
  const state = read(path.join(directory, 'supervision.json'));
  if (state.directory !== directory) throw Error('Run directory changed');
  if (['running','idle','retrying','stopping'].includes(state.status) && !alive(state.runnerPid)) {
    const file = path.join(directory, state.mode === 'design' ? '' : 'attempt-1', 'result.json');
    const result = fs.existsSync(file) && read(file);
    state.status = result?.status && result.status !== 'running' ? result.status : 'interrupted';
    state.error = result?.error || (state.status === 'interrupted' ? 'Runner exited before completion' : null);
    if (state.status !== 'interrupted') Object.assign(state, activitySummary(result), { category: result.category });
    state.orphan = alive(state.childPid);
  }
  return state;
}

export function fromTray(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid job ID');
  const state = current(read(index(id)).directory);
  if (state.id !== id) throw Error('Job changed');
  process.env.CODEX_THREAD_ID = state.chatId;
  return state.directory;
}

export function stop(directory) {
  const state = current(directory);
  if (!['running','idle','retrying'].includes(state.status)) throw Error('No active runner');
  atomic(path.join(directory,'stop.json'), { id: state.id });
  return { status: 'stopping', directory };
}

export function publish(state) {
  atomic(path.join(state.directory,'supervision.json'), state);
  if (state.chatId && process.env.LOCALAPPDATA) {
    try {
      const file = index(state.id);
      fs.mkdirSync(path.dirname(file), { recursive:true });
      atomic(file, state);
    } catch { /* The tray is optional. */ }
  }
}

export function supervise(directory, mode, task) {
  const chatId = process.env.CODEX_THREAD_ID;
  const state = { directory, mode, id: randomUUID(), runnerPid: process.pid, status:'running',
    chatId: /^[\da-f-]{36}$/i.test(chatId || '') ? chatId : null,
    preview:task.replace(/\s+/g,' ').slice(0,100), startedAt:Date.now(), lastActivity:Date.now(), retries:0 };
  let child, lastSave = 0, toolTime = 0;
  const tools = path.join(directory,'attempt-1','tools.jsonl');
  let lastStatus;
  const save = () => { publish(state); lastSave = Date.now(); lastStatus = state.status; };
  const progress = () => {
    state.lastActivity = Date.now();
    if (state.status === 'idle') state.status = 'running';
    if (Date.now() - lastSave >= 1000) save();
  };
  function poll() {
    if (fs.existsSync(path.join(directory,'stop.json')) && read(path.join(directory,'stop.json')).id === state.id) {
      state.status = 'stopping';
      if (child && !child.killed) child.kill();
    } else if (child) {
      const stamp = fs.statSync(tools, { throwIfNoEntry:false })?.mtimeMs || 0;
      if (stamp > toolTime) { toolTime = stamp; progress(); }
      if (state.status === 'running' && Date.now() - state.lastActivity >= idleMs) {
        state.status = 'idle';
        console.error('Claude progress warning:', directory, 'No events for 5 minutes. Waiting without a deadline.');
      }
    }
    if (state.status !== lastStatus || lastSave < state.lastActivity) save();
  }
  save();
  const timer = setInterval(() => {
    try { poll(); } catch (e) { console.error('Monitor:', e.message); }
  }, 1000).unref();
  return {
    state, progress,
    stopped() { poll(); return state.status === 'stopping'; },
    spawned(proc) {
      child = proc;
      state.childPid = proc.pid;
      proc.once('close', () => { child = undefined; delete state.childPid; });
      progress();
      save();
    },
    async retry(kind) {
      state.status = 'retrying';
      state.retries++;
      state.category = kind;
      save();
      console.error('Claude transient error, retrying once:', kind, directory);
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (state.status === 'retrying') state.status = 'running';
    },
    finish(result) {
      clearInterval(timer);
      const category = result.decision?.kind || result.category ||
        (result.error ? (result.cliStatus === 'success' ? 'validation' : classify({stderr:result.error}, null, null)) : null);
      Object.assign(result, { category, retries:state.retries, lastActivity:state.lastActivity,
        unfinished:complete(result.status) ? [] : [result.taskId || state.preview] });
      Object.assign(state, activitySummary(result), { status: result.status, category, error:result.error?.slice(0,500),
        finishedAt:Date.now(), url:result.url, operation:result.operation });
      try { save(); } catch (error) { console.error('Could not save supervision status:', error.message); }
    }
  };
}
