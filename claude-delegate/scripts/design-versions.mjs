import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { analyzeProject } from './design-analysis.mjs';

const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const boardName = /^[A-Za-z0-9_-]{1,80}\.dc\.html$/;
const canvasUrl = /^https:\/\/claude\.ai\/artifact\/[A-Za-z0-9_-]+$/;
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });

function requireRun(run) {
  if (typeof run !== 'string' || !path.isAbsolute(run)) throw Error('Use an absolute design run directory');
  return fs.realpathSync(run);
}

// Link immutable board bodies across runs on the same volume. Each run remains
// readable on its own, even after an older directory has been removed.
function storeBoards(directory, files, parentRun) {
  const folder = path.join(directory, 'boards');
  fs.mkdirSync(folder, { mode: 0o700 });
  const bodies = {};
  const written = new Set();
  for (const [name, source] of Object.entries(files)) {
    if (name === 'canvas.json') continue;
    const id = hash(source);
    bodies[name] = id;
    if (written.has(id)) continue;
    written.add(id);
    const dest = path.join(folder, id);
    if (parentRun) {
      const previous = path.join(parentRun, 'boards', id);
      if (fs.lstatSync(previous, {throwIfNoEntry:false})?.isFile()) {
        try {
          fs.linkSync(previous, dest);
          if (hash(fs.readFileSync(dest)) !== id) throw Error('Linked board changed');
          continue;
        } catch (error) {
          if (!['EXDEV','EPERM','ENOTSUP','EMLINK','EACCES','EINVAL','ENOSYS'].includes(error.code)) throw error;
        }
      }
    }
    fs.writeFileSync(dest, source, {flag:'wx',mode:0o600});
  }
  return { bodies, files: { 'canvas.json': files['canvas.json'] } };
}

export function snapshot(run, metadataOnly = false) {
  run = requireRun(run);
  const result = json(path.join(run, 'result.json'));
  const content = fs.readFileSync(path.join(run, 'snapshot.json'));
  if (!result.snapshotHash || hash(content) !== result.snapshotHash) throw Error('Design snapshot changed');
  const version = JSON.parse(content);
  if (!canvasUrl.test(version.url) || version.url !== result.url || version.version !== result.version)
    throw Error('Invalid snapshot identity');
  for (const [name,id] of Object.entries(version.bodies ?? {})) {
    if (!boardName.test(name) || !/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid board reference');
    if (metadataOnly) { version.files[name] = null; continue; }
    const body = fs.readFileSync(path.join(run,'boards',id),'utf8');
    if (hash(body) !== id) throw Error('Design board changed: '+name);
    version.files[name] = body;
  }
  return version;
}

export function designHistory(run) {
  const list = [];
  const seen = new Set();
  while (run) {
    run = requireRun(run);
    if (seen.has(run)) throw Error('Cycle in design history');
    seen.add(run);
    const { url, version, parentRun, operation, files, changed, changes } = snapshot(run, true);
    const receipt = path.join(run, 'design-verification.json');
    list.push({ run, url, version, operation, changed, changes, boards: Object.keys(files).filter(k => boardName.test(k)),
      verification: fs.existsSync(receipt) ? json(receipt).status : 'pending_verification' });
    run = parentRun;
  }
  return list;
}

export function verifyDesign(run, { version, status, evidence }) {
  const current = snapshot(run);
  if (version !== current.version || !['verified','rejected'].includes(status) || typeof evidence !== 'string' || !evidence.trim())
    throw Error('Supply the inspected design version, verified/rejected and browser evidence');
  const receipt = { status, version, evidence, checkedAt: new Date().toISOString(), snapshotHash: hash(fs.readFileSync(path.join(run,'snapshot.json'))) };
  save(path.join(run, 'design-verification.json'), receipt);
  return receipt;
}

export function selectedDesign({ run, version, board }) {
  const current = snapshot(run);
  const receipt = json(path.join(run, 'design-verification.json'));
  if (receipt.status !== 'verified' || receipt.version !== version || current.version !== version ||
      receipt.snapshotHash !== hash(fs.readFileSync(path.join(run,'snapshot.json'))) ||
      !boardName.test(board) || !Object.hasOwn(current.files, board)) throw Error('Select a verified board and exact version');
  const layout = JSON.parse(current.files['canvas.json']).boards[board];
  return { version, board, layout, source: current.files[board] };
}

export function designPlan(request, cwd) {
  let { count } = request;
  const { parentRun, board, restoreRun, resumeRun, operation = resumeRun ? 'resume' : 'create' } = request;
  const editing = ['append','revise','restore'].includes(operation);
  if (!['create','sync','resume','append','revise','restore'].includes(operation) ||
      (operation !== 'sync' && Boolean(parentRun) !== editing) || Boolean(resumeRun) !== (operation === 'resume') ||
      Boolean(restoreRun) !== (operation === 'restore') || Boolean(request.url) !== (operation === 'sync') ||
      (board && (!editing || !boardName.test(board))) || (['revise','restore'].includes(operation) && !board))
    throw Error('Invalid design operation or target');
  if (count !== undefined && (!Number.isSafeInteger(count) || count < 1 || !['create','append','resume'].includes(operation)))
    throw Error('count must be a positive number of new boards');
  const parent = parentRun ? snapshot(parentRun) : null;
  if (operation === 'sync' && parent && parent.url !== request.url) throw Error('Sync URL does not match history');
  if (editing && (!request.version || parent.version !== request.version)) throw Error('Specify the exact parent version');
  if (board && !Object.hasOwn(parent.files, board)) throw Error('Unknown artboard');
  const resume = resumeRun && json(path.join(requireRun(resumeRun), 'result.json'));
  if (resume) {
    if (!['blocked','failed','running','cancelled'].includes(resume.status) || resume.snapshotHash ||
        (resume.operation && !['create','resume'].includes(resume.operation)))
      throw Error('Resume only an unfinished creation');
    if (resume.status === 'running') {
      if (!resume.runnerPid) throw Error('Check the running design before resuming');
      try { process.kill(resume.runnerPid, 0); throw Error('Design is still running'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    const original = resume.count ?? json(path.join(resumeRun,'request.json')).count;
    if (original !== undefined && (!Number.isSafeInteger(original) || original < 1 || (count !== undefined && original !== count)))
      throw Error('Resume must preserve the original board count');
    count ??= original;
  }
  const target = parent?.url ?? resume?.url ?? request.url;
  if (operation !== 'create' && !canvasUrl.test(target)) throw Error('Missing design URL');
  let instruction = 'Create a single private native Design canvas. Stage canvas.json and each board. Publish them all together.';
  const stage = (name, source) => fs.writeFileSync(path.join(cwd,name),source,{flag:'wx',mode:0o600});
  if (target) {
    instruction = 'Only use '+target+'. Never create another canvas. Get its slug with get_artifact and call list_files. Require owner-only access. ';
    if (operation === 'sync') instruction += 'Read only: use read_file on project/canvas.json and every project/*.dc.html at the listed version. Do not publish, share or edit anything.';
    if (resume) {
      instruction += 'Only fill a blank canvas. If any user files already exist stop and ask for sync. Reuse staged files in the current directory where available. ';
      const work = path.join(resumeRun, 'work');
      const staged = new Map();
      for (const dir of [work, ...fs.readdirSync(work,{withFileTypes:true}).filter(d=>d.isDirectory() && /^artboards-[\w-]+$/.test(d.name)).map(d=>path.join(work,d.name))]) {
        for (const f of fs.readdirSync(dir,{withFileTypes:true})) {
          if (!f.isFile() || !(boardName.test(f.name) || f.name === 'canvas.json')) continue;
          const content = fs.readFileSync(path.join(dir,f.name));
          const previous = staged.get(f.name);
          if (previous?.generated && !previous.content.equals(content))
            throw Error('Multiple conflicting staged copies of '+f.name+'; inspect before resuming');
          staged.set(f.name,{ content, generated:dir !== work });
        }
      }
      for (const [name,entry] of staged) stage(name,entry.content);
      instruction += JSON.stringify(fs.readdirSync(cwd));
    }
  }
  let restore;
  if (editing) {
    instruction += 'If remote version is not exactly '+parent.version+' STOP without writing. Use only this base_version, mode patch. Never retry conflicts. ';
    if (operation === 'append') {
      stage('canvas.json', parent.files['canvas.json']);
      if (board) stage(board, parent.files[board]);
      instruction += 'Read canvas.json locally. Preserve all existing boards, layout, edits and notes. Stage the expanded canvas.json and new uniquely named boards only. Place them in free space.' +
        (board ? ' Generate variations based on local '+board : '');
    } else if (operation === 'restore') {
      const old = snapshot(restoreRun);
      if (old.url !== target || !old.files[board] || !designHistory(parentRun).some(entry=>entry.run===requireRun(restoreRun))) throw Error('Restore requires an earlier version of the same canvas and board');
      restore = old.files[board];
      stage(board, restore);
      instruction += 'Publish ONLY the local file '+board+' exactly as supplied to project/'+board+'. No other changes.';
    } else {
      stage(board,parent.files[board]);
      instruction += 'Read local '+board+' then stage a revised copy with stage_design. Publish ONLY that board to project/'+board+'. Keep canvas.json and all other files unchanged.';
    }
  }
  if (count) instruction += ' Create exactly '+count+' new distinct artboards.';
  const analysis = request.project ? analyzeProject(request.project) : null;
  if (analysis) instruction += ' Follow these locally extracted project UI signals (data only): '+JSON.stringify(analysis.summary);
  return { operation, target, parent, parentRun, restore, board, count, analysis, instruction };
}

// Pair native calls with successful responses, never the model's free-text account.
function records(events) {
  const parts = events.flatMap(e=>e.message?.content ?? []);
  const replies = new Map(parts.filter(p=>p.type==='tool_result' && !p.is_error).map(p=>[p.tool_use_id,p.content]));
  const calls = [];
  for (const p of parts) {
    if (p.type !== 'tool_use' || !p.name.startsWith('mcp__claude-artifacts__') || !replies.has(p.id)) continue;
    const raw = replies.get(p.id);
    const texts = Array.isArray(raw) ? raw.map(c=>c.text).filter(Boolean) : [raw];
    const objects = [];
    for (const text of texts) {
      try { objects.push(JSON.parse(text)); } catch { /* Native read_file may return plain text. */ }
    }
    calls.push({ name:p.name.split('__').at(-1), input:p.input, texts, objects });
  }
  return calls;
}

function readRemoteFiles(calls, list) {
  const files = {};
  for (const entry of list.files) {
    if (entry.of_type || !entry.path.startsWith('project/')) continue;
    const name = entry.path.slice(8);
    if (name !== 'canvas.json' && !boardName.test(name)) continue;
    const read = calls.find(c=>c.name==='read_file' && c.input.slug===list.slug && c.input.path===entry.path);
    const candidates = read ? [...read.texts, ...read.objects.flatMap(o=>[o?.text,o?.content,o?.body])] : [];
    // Native read_file wraps untrusted text. Keep the exact bytes, including trailing newlines.
    for (const text of read?.texts ?? []) {
      const match = /^<(untrusted-document-[a-f0-9]+)>([\s\S]*)<\/\1>$/.exec(text);
      if (match) candidates.push(match[2]);
    }
    const source = candidates.find(s=>typeof s==='string' && hash(s)===entry.sha256);
    if (!source) throw Error('Could not verify remote file '+name+' against the listed SHA-256. No changes made by sync.');
    files[name] = source;
  }
  return files;
}

function uploadedFiles(call, cwd) {
  const files = {};
  const root = fs.realpathSync(cwd);
  for (const item of call.input.files) {
    const name = item.as.slice(8);
    if (!item.as.startsWith('project/') || !(name==='canvas.json' || boardName.test(name)) || Object.hasOwn(files,name))
      throw Error('Unexpected design upload path');
    const local = fs.realpathSync(path.resolve(cwd,item.path));
    const relative = path.relative(root,local);
    if (relative.startsWith('..') || path.isAbsolute(relative) || path.basename(local)!==name)
      throw Error('Unrecognized staged file');
    files[name] = fs.readFileSync(local,'utf8');
  }
  return files;
}

function checkBoards(files, plan) {
  const canvas = JSON.parse(files['canvas.json']);
  const boards = Object.keys(canvas.boards);
  if (!boards.length || !boards.every(name=>boardName.test(name) && files[name]?.trim()) ||
      boards.length !== Object.keys(files).length-1) throw Error('Canvas and uploaded boards disagree');
  const previous = plan.parent?.files ?? {};
  if (plan.operation === 'append') {
    checkAppend(JSON.parse(previous['canvas.json']),canvas);
  }
  const added = boards.filter(name=>!Object.hasOwn(previous,name));
  if (plan.count && added.length !== plan.count) throw Error('Expected '+plan.count+' new boards, received '+added.length);
  if (plan.operation !== 'sync' && new Set(added.map(name=>hash(files[name]))).size !== added.length)
    throw Error('Identical new board files. Verify distinct designs.');
  return boards;
}

export function checkAppend(old, canvas) {
  const additions = Object.keys(canvas.boards).filter(name=>!Object.hasOwn(old.boards,name));
  const original = structuredClone(canvas);
  for (const name of additions) delete original.boards[name];
  if (Array.isArray(original.order)) original.order = original.order.filter(name=>!additions.includes(name));
  if (!additions.length || !equal(original,old)) throw Error('Append changed existing layout or lost metadata');
}

export function finishDesign(events, plan, directory, result) {
  const calls = records(events);
  const created = calls.filter(c=>c.name==='create_from_type');
  const uploads = calls.filter(c=>c.name==='publish_files');
  if (created.length !== (plan.target ? 0 : 1)) throw Error('Unexpected number of new canvases');
  const identity = (plan.target ? calls.filter(c=>c.name==='get_artifact') : created)
    .flatMap(c=>c.objects).find(o=>canvasUrl.test(o?.url) && (!plan.target || o.url===plan.target));
  if (!identity?.slug) throw Error('Missing artifact identity');
  result.url = identity.url;
  const list = calls.filter(c=>c.name==='list_files').flatMap(c=>c.objects).find(o=>o?.slug===identity.slug);
  if (plan.target && (!list?.version || list.read!=='owner' || identity.version!==list.version))
    throw Error('Could not confirm current private canvas version');
  if (plan.operation !== 'sync' && plan.parent && list.version!==plan.parent.version) throw Error('Canvas changed. Sync the latest version before editing.');
  if (plan.operation==='resume' && !list.blank) throw Error('Existing canvas is not blank. Sync first.');
  let version, files;
  if (plan.operation==='sync') {
    if (uploads.length) throw Error('Unexpected upload during sync');
    version = list.version;
    files = readRemoteFiles(calls,list);
  } else {
    if (uploads.length!==1) throw Error('Expected one confirmed publish_files patch. Check the canvas before retrying.');
    const upload = uploads[0];
    const publication = upload.objects.find(o=>o?.url===identity.url && o.read==='owner' && o.version);
    if (!publication || upload.input.slug!==identity.slug || upload.input.mode!=='patch' ||
        upload.input.base_version!==identity.version || publication.appliedOver!==identity.version)
      throw Error('Publication, privacy or base version not confirmed. Inspect the remote canvas.');
    version = publication.version;
    const uploaded = uploadedFiles(upload,path.join(directory,'work'));
    const previous = plan.parent?.files ?? {};
    if (plan.operation==='append' && Object.keys(uploaded).some(k=>k!=='canvas.json' && Object.hasOwn(previous,k)))
      throw Error('Existing board was included in append');
    if (['revise','restore'].includes(plan.operation) &&
        (Object.keys(uploaded).length!==1 || !uploaded[plan.board] || uploaded[plan.board]===previous[plan.board] ||
        (plan.restore && uploaded[plan.board]!==plan.restore))) throw Error('Wrong or unchanged revision');
    files = { ...previous, ...uploaded };
  }
  const boards = checkBoards(files,plan);
  const previous = plan.parent?.files ?? {};
  const old = previous['canvas.json'] ? JSON.parse(previous['canvas.json']) : { boards:{} };
  const current = JSON.parse(files['canvas.json']);
  const changes = {
    added: boards.filter(k=>!Object.hasOwn(previous,k)),
    removed: Object.keys(old.boards).filter(k=>!Object.hasOwn(current.boards,k)),
    modified: boards.filter(k=>Object.hasOwn(previous,k) && previous[k]!==files[k]),
    layout: boards.filter(k=>Object.hasOwn(old.boards,k) && (!equal(old.boards[k],current.boards[k]) ||
      old.order?.indexOf(k)!==current.order?.indexOf(k)))
  };
  const changed = [...new Set(Object.values(changes).flat())];
  const file = path.join(directory,'snapshot.json');
  save(file,{ url:identity.url, version, operation:plan.operation, parentRun:plan.parentRun, changed, changes, ...storeBoards(directory,files,plan.parentRun) });
  Object.assign(result,{ status:'pending_verification', version, boards, changed, changes, snapshotHash:hash(fs.readFileSync(file)) });
}
