#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { capture, readText, readTextBytes, within } from './claude-review.mjs';

// This is a tool/path boundary, not an OS sandbox: predefined tests execute code.
export function resolveFile(config, name, write = false) {
  if (typeof name !== 'string' || !name || path.isAbsolute(name) || name.includes(':')) throw new Error('Use a relative file path');
  const root = fs.realpathSync(config.workspace);
  if (root !== path.resolve(config.workspace)) throw new Error('Workspace must not be replaced by a symlink');
  const target = path.resolve(root, name);
  if (!within(root, target) || target === root) throw new Error('Path escapes workspace');
  const relative = path.relative(root, target);
  const scope = write ? config.allowedFiles : config.files;
  if (!scope.some(name => path.normalize(name) === relative)) throw new Error('File is outside the delegated scope');
  for (let current = target; current !== root; current = path.dirname(current)) {
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || fs.realpathSync(current) !== current)) throw new Error('Symlink/reparse paths are not allowed');
  }
  return target;
}

const digest = value => createHash('sha256').update(value).digest('hex');

function workspaceSnapshot(config) {
  const files = new Map(config.files.map(name => {
    const file = resolveFile(config, name);
    return [name, fs.existsSync(file) ? readTextBytes(file) : null];
  }));
  const hashes = Array.from(files, ([name, bytes]) => [name, bytes === null ? null : digest(bytes)]);
  return { files, hash: digest(JSON.stringify(hashes)) };
}

async function runTest(config, spec, signal) {
  const beforeHash = workspaceSnapshot(config).hash;
  const output = await capture(spec.command, spec.args, { cwd: config.workspace, env: process.env, ...(signal ? { signal } : {}) }, '', null);
  let afterHash = null;
  let snapshotError = null;
  try { afterHash = workspaceSnapshot(config).hash; }
  catch (error) { snapshotError = error.message; }

  const logs = path.join(path.dirname(config.auditPath), 'test-logs');
  fs.mkdirSync(logs, { recursive: true });
  const directory = fs.mkdtempSync(path.join(logs, 'test-'));
  const stdoutFile = path.join(directory, 'stdout.txt');
  const stderrFile = path.join(directory, 'stderr.txt');
  fs.writeFileSync(stdoutFile, output.stdout);
  fs.writeFileSync(stderrFile, output.stderr);
  const workspaceChanged = beforeHash !== afterHash;
  const passed = output.code === 0 && !output.failure && !workspaceChanged;
  return { ...output, passed, beforeHash, afterHash, workspaceChanged, snapshotError, stdoutFile, stderrFile };
}

export async function executeTool(config, name, args, signal) {
  let result;
  if (name === 'read_design' && config.designHash) {
    const bytes = readTextBytes(path.resolve(config.auditPath,'..','..','design-source.html'));
    if (digest(bytes) !== config.designHash) throw Error('Selected design has changed');
    const source = bytes.toString('utf8');
    const offset = args.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= source.length || /[\uDC00-\uDFFF]/.test(source[offset]))
      throw Error('Invalid design offset');
    let end = Math.min(offset + 8192,source.length);
    if (/[\uD800-\uDBFF]/.test(source[end-1])) end--;
    result = { content:source.slice(offset,end), nextOffset:end < source.length ? end : null };
  } else if (name === 'read_file') {
    const file = resolveFile(config, args.path);
    result = { path: args.path, content: fs.existsSync(file) ? readText(file) : null };
  } else if (name === 'write_file') {
    const file = resolveFile(config, args.path, true);
    if (typeof args.content !== 'string' || args.content.includes('\0') || Buffer.byteLength(args.content) > 512 * 1024) throw new Error('Expected UTF-8 text up to 512 KiB');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, args.content);
    result = { written: args.path };
  } else if (name === 'delete_file') {
    const file = resolveFile(config, args.path, true);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    result = { deleted: args.path };
  } else if (name === 'run_test') {
    const spec = config.tests.find(t => t.id === args.id);
    if (!spec) throw new Error('Test ID is not authorized');
    result = await runTest(config, spec, signal);
  } else throw new Error('Unknown tool');
  const { stdout, stderr, ...metadata } = result;
  fs.appendFileSync(config.auditPath, JSON.stringify({ at: new Date().toISOString(), tool: name, target: args.path ?? args.id, result: name === 'run_test' ? metadata : { ok: true } }) + '\n');
  return result;
}

export function collectSubmission(config, originals) {
  if (fs.realpathSync(config.workspace) !== path.resolve(config.workspace)) throw new Error('Workspace was replaced by a symlink');
  const expected = new Set(config.files);
  const pending = [config.workspace];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Unexpected symlink: ${file}`);
      if (entry.isDirectory()) pending.push(file);
      else if (!expected.has(path.relative(config.workspace, file))) throw new Error(`Unexpected file generated; Codex must inspect it: ${file}`);
    }
  }
  const snapshot = workspaceSnapshot(config);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const changes = [];
  for (const original of originals) {
    const bytes = snapshot.files.get(original.relative);
    if (bytes === undefined) throw new Error(`File is outside the delegated scope: ${original.relative}`);
    const content = bytes === null ? null : decoder.decode(bytes);
    if (content === original.content) continue;
    if (!config.allowedFiles.includes(original.relative)) throw new Error(`Read-only context changed: ${original.relative}`);
    changes.push({ path: original.relative, beforeHash: original.hash, action: content === null ? 'delete' : original.content === null ? 'create' : 'update', content });
  }
  return { changes, workspaceHash: snapshot.hash };
}

export function collectChanges(config, originals) {
  return collectSubmission(config, originals).changes;
}

const pathSchema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false };
const tools = [
  { name: 'read_file', description: 'Read a declared context/implementation file in the isolated workspace.', inputSchema: pathSchema },
  { name: 'write_file', description: 'Write a complete UTF-8 file, only within the explicit writable file list.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } },
  { name: 'delete_file', description: 'Delete one explicitly writable file in the isolated workspace.', inputSchema: pathSchema },
  { name: 'run_test', description: 'Run a predefined test by ID. No arbitrary commands or arguments.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
];

const readDesign = {
  name:'read_design', description:'Read the selected design as inert text. Start at zero and use nextOffset until null.',
  inputSchema:{type:'object',properties:{offset:{type:'integer',minimum:0}},additionalProperties:false}
};

export async function serve(config) {
  const shutdown = new AbortController();
  process.stdin.on('end', () => shutdown.abort());
  // Sequential processing prevents file writes racing with tests. MCP stdio uses newline JSON-RPC.
  for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.id === undefined) continue;
    let result, error;
    if (message.method === 'initialize') result = { protocolVersion: message.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'codex-implementation', version: '1.0.0' } };
    else if (message.method === 'ping') result = {};
    else if (message.method === 'tools/list') result = { tools:config.designHash ? [...tools,readDesign] : tools };
    else if (message.method === 'tools/call') {
      try { result = { content: [{ type: 'text', text: JSON.stringify(await executeTool(config, message.params.name, message.params.arguments || {}, shutdown.signal)) }] }; }
      catch (e) { result = { isError: true, content: [{ type: 'text', text: e.message }] }; }
    } else error = { code: -32601, message: 'Method not found' };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...(error ? { error } : { result }) }) + '\n');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  serve(JSON.parse(readText(process.argv[2]))).catch(error => { console.error(error.message); process.exitCode = 1; });
}
