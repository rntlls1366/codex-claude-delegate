import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { designPlan, finishDesign, designHistory, verifyDesign } from '../claude-delegate/scripts/design-versions.mjs';
import { analyzeProject } from '../claude-delegate/scripts/design-analysis.mjs';
import { usageDecision, designOutcome, prepare, verifyFreshness, selectAttempt, checkedEnvironment, buildArguments, findClaude, capture, run, configuredModel, claudeResetAt } from '../claude-delegate/scripts/claude-review.mjs';
import { executeTool, collectChanges } from '../claude-delegate/scripts/implementation-server.mjs';
import { codexGauge, readCodexUsage } from '../claude-delegate/scripts/codex-usage.mjs';
import { openActivityRecord } from '../claude-delegate/scripts/activity-monitor.mjs';
import { recover } from '../claude-delegate/scripts/claude-review.mjs';
import { supervise, current, idleMs, classify } from '../claude-delegate/scripts/supervision.mjs';

// Mock delegations must not start the user's tray or publish test jobs to it.
delete process.env.CODEX_THREAD_ID;
const runner = fileURLToPath(new URL('../claude-delegate/scripts/claude-review.mjs', import.meta.url));

test('activity publishes the prompt prefix and spawn time of each live worker', t => {
  const directory = path.join(fixture(t).base, 'activity');
  const record = openActivityRecord(directory, 'chat', null, 4);
  t.after(() => record.close());
  const file = path.join(directory, fs.readdirSync(directory)[0]);
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const children = [new EventEmitter(), new EventEmitter()];
  const first = record.task(), second = record.task();
  const since = Date.now();
  assert.deepEqual(read().sessions, []);
  first.spawned(children[0], '  첫째\n작업  ');
  const family = '👩‍💻';
  second.spawned(children[1], '가'.repeat(71) + family + '숨김');
  record.task().finish();
  record.skip(1);
  const { running, queued, sessions } = read();
  assert.deepEqual([running, queued], [2, 0]);
  assert.deepEqual(sessions.map(s => s.preview), ['첫째 작업', '가'.repeat(71) + family + '...']);
  assert.notEqual(sessions[0].id, sessions[1].id);
  assert(sessions.every(s => s.startedAt >= since && s.startedAt <= Date.now()));
  children[0].emit('close');
  first.finish();
  assert.deepEqual(read().sessions, [sessions[1]]);
  children[1].emit('close');
  second.finish();
  assert.deepEqual([read().sessions, read().running, read().queued], [[], 0, 0]);
  record.close();
  assert(!fs.existsSync(file));
});

test('Codex gauge uses the Codex five-hour bucket and distinguishes zero from unavailable', () => {
  const short = { usedPercent: 0, windowDurationMins: 300, resetsAt: 1800000000 };
  const other = { usedPercent: 90, windowDurationMins: 10080 };
  assert.deepEqual(codexGauge({ rateLimitsByLimitId: { codex: { primary: other, secondary: short } } }),
    { usedPercentage: 0, windowMinutes: 300, resetAt: 1800000000,
      weekly: { usedPercentage: 90, windowMinutes: 10080, resetAt: null } });
  assert.deepEqual(codexGauge({ rateLimits: { primary: other } }),
    { usedPercentage: 90, windowMinutes: 10080, resetAt: null });
  assert.throws(() => codexGauge({ rateLimits: { limitId: 'another', primary: short } }));
  for (const usedPercent of [null, undefined, -1, 101]) {
    assert.throws(() => codexGauge({ rateLimits: { primary: { usedPercent } } }));
  }
});

test('Codex gauge initializes stdio and only requests account rate limits', async t => {
  const f = fixture(t);
  const server = path.join(f.base, 'app-server.mjs');
  fs.writeFileSync(server, `
    import assert from 'node:assert/strict';
    import readline from 'node:readline';
    assert.deepEqual(process.argv.slice(2), ['app-server', '--listen', 'stdio://']);
    const expected = ['initialize', 'initialized', 'account/rateLimits/read'];
    for await (const line of readline.createInterface({ input: process.stdin })) {
      const message = JSON.parse(line);
      assert.equal(message.method, expected.shift());
      if (message.method === 'initialize') console.log(JSON.stringify({ id: message.id, result: {} }));
      if (message.method === 'account/rateLimits/read') {
        console.log(JSON.stringify({ method: 'account/updated', params: {} }));
        console.log(JSON.stringify({ id: message.id, result: { rateLimits: { primary: { usedPercent: 32 } } } }));
      }
    }
  `);
  assert.equal((await readCodexUsage(process.execPath, [server])).usedPercentage, 32);
});

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-test-'));
  t.after(() => {
    const resolved = fs.realpathSync(base);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert(path.basename(resolved).startsWith('delegate-test-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const root = path.join(base, 'repo'), home = path.join(base, 'codex');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'other'));
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'AGENTS.md'), 'Global: Korean commits');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Root rules');
  fs.writeFileSync(path.join(root, 'src', 'AGENTS.md'), 'Shadowed');
  fs.writeFileSync(path.join(root, 'src', 'AGENTS.override.md'), 'Scoped override');
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'export const value = 1;');
  fs.writeFileSync(path.join(root, 'other', 'b.js'), 'export const other = 2;');
  const request = { root, files: ['src/a.js', 'other/b.js'], task: 'Review', conversationInstructions: 'Review only, follow scope', authorization: 'Claude에게 검토시켜줘', model: 'sonnet', modelSource: 'codex', modelReason: 'Bounded review', fallbackNames: [] };
  return { base, root, home, request, out: path.join(base, 'job'), env: { CODEX_HOME: home, CODEX_THREAD_ID: '' } };
}

test('instruction chains respect global, root, overrides and sibling scopes', t => {
  const f = fixture(t);
  const manifest = prepare(f.request, f.out, f.env);
  assert.deepEqual(manifest.files.map(x => x.instructions.length), [3, 2]);
  assert.equal(manifest.files[0].instructions.at(-1), path.join(f.root, 'src', 'AGENTS.override.md'));
  const packet = JSON.parse(fs.readFileSync(path.join(f.out, 'packet.json'), 'utf8'));
  assert(!packet.instructionSources.some(x => x.content === 'Shadowed'));
  assert.equal(verifyFreshness(f.out).manifest.model, configuredModel().model);
});

test('fallbacks and nonempty discovery match the explicit ordered configuration', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'other', 'AGENTS.override.md'), '  ');
  fs.writeFileSync(path.join(f.root, 'other', 'TEAM.md'), 'Fallback');
  f.request.fallbackNames = ['TEAM.md'];
  const manifest = prepare(f.request, f.out, f.env);
  assert.equal(manifest.files[1].instructions.at(-1), path.join(f.root, 'other', 'TEAM.md'));
});

test('refuses path traversal, absolute files, directories and unsafe fallback names', t => {
  const f = fixture(t);
  for (const file of ['../outside.js', path.join(f.root, 'src', 'a.js'), 'src']) {
    assert.throws(() => prepare({ ...f.request, files: [file] }, f.out, f.env));
  }
  assert.throws(() => prepare({ ...f.request, fallbackNames: ['../AGENTS.md'] }, f.out, f.env));
  assert(!fs.existsSync(f.out));
});

test('refuses directory junctions leaving root', t => {
  const f = fixture(t);
  fs.symlinkSync(f.home, path.join(f.root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepare({ ...f.request, files: ['escape/AGENTS.md'] }, f.out, f.env), /escapes root/);
});

test('rejects a nested repository root that would omit parent instructions', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, '.git'));
  assert.throws(() => prepare({ ...f.request, root: path.join(f.root, 'src'), files: ['a.js'] }, f.out, f.env), /use the repository root/);
});

test('skill metadata permits discovery for natural-language delegation', () => {
  // This skill intentionally uses only plain one-line strings in its frontmatter.
  const file = new URL('../claude-delegate/SKILL.md', import.meta.url);
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const match = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert(match);
  const fields = Object.fromEntries(match[1].split('\n').map(line => {
    const entry = line.match(/^([a-z-]+): ([^\n]+)$/);
    assert(entry, 'Only the supported simple YAML fields are expected');
    return [entry[1], entry[2]];
  }));
  assert.deepEqual(Object.keys(fields).sort(), ['description', 'name']);
  assert.match(fields.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert(fields.name.length <= 64);
  assert(fields.description.length > 0 && fields.description.length <= 1024);
  assert(!/[<>]/.test(fields.description));
  assert(!/^\s*\[TODO:/m.test(text));
  const policy = fs.readFileSync(new URL('../claude-delegate/agents/openai.yaml', import.meta.url), 'utf8');
  assert.match(policy, /allow_implicit_invocation: true/);
  assert(fs.existsSync(new URL('../claude-delegate/scripts/claude-review.mjs', import.meta.url)));
});

test('rejects modified source and newly introduced instruction overrides', t => {
  const f = fixture(t);
  prepare(f.request, f.out, f.env);
  const source = path.join(f.root, 'src', 'a.js');
  fs.appendFileSync(source, '\n// changed');
  assert.throws(() => verifyFreshness(f.out), /Source changed/);
  fs.writeFileSync(source, 'export const value = 1;');
  fs.writeFileSync(path.join(f.root, 'AGENTS.override.md'), 'New rules');
  assert.throws(() => verifyFreshness(f.out), /Instruction discovery changed/);
});

test('rejects altered packet and oversized bundles instead of truncating', t => {
  const f = fixture(t);
  prepare(f.request, f.out, f.env);
  fs.appendFileSync(path.join(f.out, 'packet.json'), ' ');
  assert.throws(() => verifyFreshness(f.out), /packet has changed/);
  fs.writeFileSync(path.join(f.root, 'src', 'a.js'), 'a'.repeat(512 * 1024));
  assert.throws(() => prepare(f.request, path.join(f.base, 'large'), f.env), /exceeds/);
  assert(!fs.existsSync(path.join(f.base, 'large')));
});

test('model config overrides request and saved models and prohibits escalation', t => {
  const f = fixture(t);
  f.request.modelSource = 'user';
  const manifest = prepare(f.request, f.out, f.env);
  assert.equal(manifest.model, configuredModel().model);
  assert.equal(manifest.modelSource, 'config');
  assert.equal(selectAttempt({ ...manifest, model: 'obsolete-model' }, f.out, false).model, configuredModel().model);
  assert.throws(() => selectAttempt(manifest, f.out, true, 'Issue'), /escalation is disabled/);
  fs.mkdirSync(path.join(f.out, 'attempt-1'));
  assert.throws(() => selectAttempt(manifest, f.out, false), /already exists/);
});

test('model config accepts aliases and full IDs and rejects invalid settings', t => {
  const f = fixture(t);
  const configFile = path.join(f.base, 'model-config.json');
  for (const model of ['opus', 'claude-sonnet-4-6', 'sonnet']) {
    fs.writeFileSync(configFile, JSON.stringify({ model }));
    assert.deepEqual(configuredModel(configFile), { model, configFile });
  }
  for (const invalid of ['', '{}', 'null', '{"model":123}', '{"model":""}', '{"model":"$(whoami)"}']) {
    fs.writeFileSync(configFile, invalid);
    assert.throws(() => configuredModel(configFile));
  }
  fs.unlinkSync(configFile);
  assert.throws(() => configuredModel(configFile), { code: 'ENOENT' });
});

test('a freshly installed skill works as shipped and rereads model changes at execution', async t => {
  const f = fixture(t);
  const installedSkill = path.join(f.home, 'skills', 'claude-delegate');
  fs.cpSync(fileURLToPath(new URL('../claude-delegate', import.meta.url)), installedSkill, { recursive: true });
  fs.writeFileSync(path.join(f.root, 'model-config.json'), '{"model":"sonnet"}\n');
  const installedRunner = path.join(installedSkill, 'scripts', 'claude-review.mjs');
  const args = [installedRunner, 'prepare', '--request', '-', '--out', f.out];
  const options = { cwd: f.root, env: { ...process.env, ...f.env } };
  const prepared = await capture(process.execPath, args, options, JSON.stringify(f.request), 10000);
  assert.equal(prepared.code, 0, prepared.stderr);
  assert.equal(JSON.parse(prepared.stdout).model, 'opus');
  const configFile = path.join(installedSkill, 'model-config.json');
  const { manifest } = verifyFreshness(f.out);
  assert.equal(manifest.modelConfigFile, configFile);

  fs.writeFileSync(configFile, '{"model":"claude-sonnet-4-6"}\n');
  const installed = await import(pathToFileURL(installedRunner).href);
  const attempt = installed.selectAttempt(manifest, f.out, false);
  assert.equal(attempt.model, 'claude-sonnet-4-6');
  assert.equal(attempt.modelConfigFile, configFile);
});

test('rejects credential/provider overrides without disclosing values', () => {
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'NODE_OPTIONS']) {
    assert.throws(() => checkedEnvironment({ [key]: 'SECRET' }), error => error.message.includes(key) && !error.message.includes('SECRET'));
  }
  assert.equal(checkedEnvironment({ PATH: 'test' }).PATH, 'test');
});

for (const mode of ['review', 'implement']) test(mode + ' enables extensions with automatic permission checks', () => {
  const args = buildArguments('opus', mode);
  assert.equal(args[args.indexOf('--model') + 1], 'opus');
  assert.equal(args[args.indexOf('--tools') + 1], 'Skill,ToolSearch,WaitForMcpServers');
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto');
  assert(!args.includes('--strict-mcp-config'));
  assert(!args.includes('--disable-slash-commands'));
  assert(args.includes('--append-system-prompt'));
  assert(JSON.parse(args[args.indexOf('--settings') + 1]).disableAllHooks);
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]).claudeMdExcludes, ['**/*']);
  assert(!args.includes('--restricted'));
  assert(args.includes('--no-session-persistence'));
  assert(!args.includes('--bare'));
  assert(!args.includes('--dangerously-skip-permissions'));
  assert(!args.includes('--effort'));
  assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).effortLevel, undefined);
});

test('native discovery and spawning do not interpret shell syntax', async t => {
  const f = fixture(t);
  const entry = path.join(f.base, 'fake.mjs');
  fs.writeFileSync(entry, 'console.log(process.argv[2]);');
  const found = findClaude(entry, {});
  const result = await capture(found.command, [...found.prefix, '$(whoami); `echo bad`'], { cwd: f.base }, '', 3000);
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), '$(whoami); `echo bad`');
  assert.throws(() => findClaude(path.join(f.base, 'fake.cmd'), {}), /Shell shims/);
});

test('delegation ignores legacy time limits and can wait without a timer', async t => {
  const f = fixture(t);
  const manifest = prepare({ ...f.request, timeoutSeconds: 1 }, f.out, f.env);
  assert.equal(Object.hasOwn(manifest, 'timeoutSeconds'), false);
  const result = await capture(process.execPath, ['-e', 'setTimeout(() => console.log("done"), 100)'], { cwd: f.base }, '', null);
  assert.equal(result.failure, null);
  assert.equal(result.stdout.trim(), 'done');
});

test('child timeout is bounded and UTF-8 survives split output chunks', async t => {
  const f = fixture(t);
  const entry = path.join(f.base, 'unicode.mjs');
  fs.writeFileSync(entry, 'const b=Buffer.from("검토 완료"); process.stdout.write(b.subarray(0,1)); setTimeout(()=>process.stdout.write(b.subarray(1)),20);');
  const result = await capture(process.execPath, [entry], { cwd: f.base }, '', 3000);
  assert.equal(result.stdout, '검토 완료');
  const timed = await capture(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { cwd: f.base }, '', 100);
  assert.equal(timed.failure, 'timeout');
});

test('end-to-end fake CLI uses the configured model and blocks escalation', async t => {
  const f = fixture(t);
  prepare(f.request, f.out, f.env);
  const cli = path.join(f.base, 'claude.mjs');
  fs.writeFileSync(cli, `
    if(process.argv[2]==='--version') console.log('2.1.316 (Claude Code)');
    else if(process.argv[2]==='update') console.log('Already up to date');
    else if(process.argv[2]==='auth') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'}));
    else {
      let input=''; for await (const chunk of process.stdin) input+=chunk;
      if(!input.includes('Global: Korean commits') || !input.includes('Scoped override')) process.exit(3);
      const args=process.argv.slice(2);
      if(!args[args.indexOf('--tools')+1].includes('Skill') || process.env.ENABLE_CLAUDEAI_MCP_SERVERS!=='true' || args.includes('--bare')) process.exit(4);
      const model=args[args.indexOf('--model')+1];
      console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:{outcome:'reviewed',evidence:'검토 완료',findings:[]},modelUsage:{[model+'-resolved']:{}}}));
    }
  `);
  const first = await run(f.out, { claude: cli });
  assert.equal(first.status, 'success');
  assert.equal(first.actualModel, configuredModel().model + '-resolved');
  await assert.rejects(run(f.out, { claude: cli, escalate: true, reason: 'Again' }), /escalation is disabled/);
});

test('one-step delegation runs with global and ancestor Claude instructions in place', async t => {
  const f = fixture(t);
  const userProfile = path.join(f.base, 'profile');
  fs.mkdirSync(path.join(userProfile, '.claude'), { recursive: true });
  const ambient = [path.join(userProfile, '.claude', 'CLAUDE.md'), path.join(f.base, 'CLAUDE.local.md')];
  for (const file of ambient) fs.writeFileSync(file, 'ambient fixture marker');
  const cli = path.join(f.base, 'mock-claude.mjs');
  fs.writeFileSync(cli, `
    if (process.argv[2] === '--version') console.log('2.1.322');
    else if (process.argv[2] === 'update') console.log('Up to date');
    else if (process.argv[2] === 'auth') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'}));
    else {
      let input = '';
      for await (const chunk of process.stdin) input += chunk;
      if (input.includes('ambient fixture marker') || !input.includes('Scoped override')) process.exit(1);
      console.log(JSON.stringify({type:'result',subtype:'success',structured_output:{outcome:'reviewed',evidence:'reviewed',findings:[]}}));
    }
  `);
  const env = { ...process.env, ...f.env, HOME: userProfile, USERPROFILE: userProfile, TMPDIR: f.base, TEMP: f.base, TMP: f.base };
  const result = await capture(process.execPath, [runner, 'delegate', '--request', '-', '--claude', cli],
    { cwd: f.root, env }, JSON.stringify(f.request), 15000);
  assert.equal(result.code, 0, result.stderr);
  const job = JSON.parse(result.stdout);
  assert.equal(job.review, 'reviewed');
  assert.equal(path.dirname(job.directory), f.base);
  assert.equal(verifyFreshness(job.directory).manifest.root, f.root);
  for (const file of ambient) assert.equal(fs.readFileSync(file, 'utf8'), 'ambient fixture marker');
});

test('empty authentication output fails closed without calling the model', async t => {
  const f = fixture(t);
  prepare(f.request, f.out, f.env);
  const cli = path.join(f.base, 'claude.mjs');
  fs.writeFileSync(cli, 'if(process.argv[2]==="--version") console.log("2.1.316"); else if(process.argv[2]==="update") console.log("Up to date"); else if(process.argv[2]!=="auth") process.exit(42);');
  await assert.rejects(run(f.out, { claude: cli }), /Subscription login could not be confirmed/);
  const result = JSON.parse(fs.readFileSync(path.join(f.out, 'attempt-1', 'result.json'), 'utf8'));
  assert.equal(result.status, 'failed');
  assert(!fs.existsSync(path.join(f.out, 'attempt-1', 'stdout.txt')));
});

test('source changes during preflight stop the delegate and persist the reason', async t => {
  const f = fixture(t);
  prepare(f.request, f.out, f.env);
  const cli = path.join(f.base, 'claude.mjs');
  fs.writeFileSync(cli, `
    import fs from 'node:fs';
    if (process.argv[2] === '--version') console.log('2.1.322');
    else if (process.argv[2] === 'update') fs.appendFileSync(${JSON.stringify(path.join(f.root, 'src', 'a.js'))}, '\\n// concurrently edited');
    else if (process.argv[2] === 'auth') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'}));
    else fs.writeFileSync(${JSON.stringify(path.join(f.base, 'model-called'))}, 'called');
  `);
  await assert.rejects(run(f.out, { claude: cli }), /Source changed/);
  const result = JSON.parse(fs.readFileSync(path.join(f.out, 'attempt-1', 'result.json'), 'utf8'));
  assert.equal(result.status, 'failed');
  assert.match(result.error, /Source changed/);
  assert(!fs.existsSync(path.join(f.base, 'model-called')));
});

test('zero exit status with error envelope is not a successful review', async t => {
  const f = fixture(t);
  prepare(f.request, f.out, f.env);
  const cli = path.join(f.base, 'claude.mjs');
  fs.writeFileSync(cli, `
    if(process.argv[2]==='--version') console.log('2.1.316 (Claude Code)');
    else if(process.argv[2]==='update') console.log('Already up to date');
    else if(process.argv[2]==='auth') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'}));
    else { process.stdin.resume(); process.stdin.on('end',()=>console.log(JSON.stringify({type:'result',subtype:'success',is_error:true,result:'Quota error'}))); }
  `);
  await assert.rejects(run(f.out, { claude: cli }), /invalid result/);
  await assert.rejects(run(f.out, { claude: cli, escalate: true, reason: 'Retry' }), /escalation is disabled/);
});

test('implementation collects nested rules for new files and protects guidance', t => {
  const f = fixture(t);
  const request = { ...f.request, mode: 'implement', architecture: 'Keep the existing API.', acceptanceCriteria: 'New module exports value.', files: ['src/new/deep.js'], allowedFiles: ['src/new/deep.js'], tests: [] };
  const manifest = prepare(request, f.out, f.env);
  assert.equal(manifest.files[0].hash, null);
  assert.equal(manifest.files[0].instructions.at(-1), path.join(f.root, 'src', 'AGENTS.override.md'));
  verifyFreshness(f.out);
  fs.mkdirSync(path.join(f.root, 'src', 'new'));
  fs.writeFileSync(path.join(f.root, 'src', 'new', 'AGENTS.md'), 'New scoped rule');
  assert.throws(() => verifyFreshness(f.out), /discovery changed/);
  assert.throws(() => prepare({ ...request, files: ['AGENTS.md'], allowedFiles: ['AGENTS.md'] }, path.join(f.base, 'invalid'), f.env), /Cannot delegate/);
  assert.throws(() => prepare({ ...request, architecture: '' }, path.join(f.base, 'invalid'), f.env), /architecture/);
});

test('implementation tools enforce declared read/write paths and fixed tests', async t => {
  const f = fixture(t);
  const config = { workspace: f.root, files: ['src/a.js', 'other/b.js', 'new.js'], allowedFiles: ['src/a.js', 'new.js'], tests: [{ id: 'unit', command: process.execPath, args: ['-e', 'console.log("ok")'] }], auditPath: path.join(f.base, 'tools.jsonl') };
  await assert.rejects(executeTool(config, 'write_file', { path: 'other/b.js', content: 'bad' }), /outside/);
  await assert.rejects(executeTool(config, 'read_file', { path: '../codex/AGENTS.md' }), /escapes/);
  await assert.rejects(executeTool(config, 'run_test', { id: 'shell' }), /not authorized/);
  await executeTool(config, 'write_file', { path: 'new.js', content: 'export const created = true;' });
  assert.equal((await executeTool(config, 'read_file', { path: 'new.js' })).content, 'export const created = true;');
  assert.equal((await executeTool(config, 'run_test', { id: 'unit' })).passed, true);
  await executeTool(config, 'delete_file', { path: 'new.js' });
  assert.equal((await executeTool(config, 'read_file', { path: 'new.js' })).content, null);
});

test('run_test has no deadline and still honors shutdown', async t => {
  const f = fixture(t);
  const config = {
    workspace: f.root, files: ['src/a.js'], auditPath: path.join(f.base, 'tools.jsonl'),
    tests: [
      { id: 'unit', command: process.execPath, args: ['-e', 'console.log("done")'] },
      { id: 'pending', command: process.execPath, args: ['-e', 'setTimeout(() => {}, 10000)'] },
    ],
  };
  const timer = t.mock.method(globalThis, 'setTimeout');
  const run = executeTool(config, 'run_test', { id: 'unit' });
  const deadlines = timer.mock.callCount();
  timer.mock.restore();
  assert.equal((await run).passed, true);
  assert.equal(deadlines, 0);

  const shutdown = new AbortController();
  const pending = executeTool(config, 'run_test', { id: 'pending' }, shutdown.signal);
  shutdown.abort();
  const result = await pending;
  assert.equal(result.passed, false);
  assert.match(result.failure, /abort/i);
});

test('workspace validation detects unlisted outputs and changed read-only context', t => {
  const f = fixture(t);
  const config = { workspace: path.join(f.root, 'other'), files: ['b.js'], allowedFiles: [] };
  const originals = [{ relative: 'b.js', content: 'export const other = 2;', hash: 'baseline' }];
  fs.writeFileSync(path.join(config.workspace, 'extra.js'), 'unexpected');
  assert.throws(() => collectChanges(config, originals), /Unexpected file/);
  fs.unlinkSync(path.join(config.workspace, 'extra.js'));
  fs.writeFileSync(path.join(config.workspace, 'b.js'), 'changed');
  assert.throws(() => collectChanges(config, originals), /Read-only/);
});

test('implementation file tools reject dangling junctions even for declared paths', async t => {
  const f = fixture(t);
  const target = path.join(f.base, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(f.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.rmdirSync(target);
  const relative = path.join('linked', 'new.js');
  const config = { workspace: f.root, files: [relative], allowedFiles: [relative], tests: [], auditPath: path.join(f.base, 'audit.jsonl') };
  await assert.rejects(executeTool(config, 'write_file', { path: relative, content: 'bad' }), /Symlink/);
  assert(!fs.existsSync(target));
});

test('implementation lifecycle retains changes, checks fresh test evidence, never integrates', async t => {
  const f = fixture(t);
  const server = new URL('../claude-delegate/scripts/implementation-server.mjs', import.meta.url).href;
  for (const behavior of ['pass', 'stale', 'missing']) {
    const out = path.join(f.base, behavior);
    const request = { ...f.request, mode: 'implement', architecture: 'Keep exports stable.', acceptanceCriteria: 'value is 2', files: ['src/a.js'], allowedFiles: ['src/a.js'], tests: [{ id: 'unit', command: process.execPath, args: ['-e', 'const fs=require("fs");if(!fs.readFileSync("src/a.js","utf8").includes("2"))process.exit(1);'] }] };
    prepare(request, out, f.env);
    const cli = path.join(f.base, `fake-${behavior}.mjs`);
    fs.writeFileSync(cli, `
      import fs from 'node:fs';
      import {executeTool} from ${JSON.stringify(server)};
      if(process.argv[2]==='--version') console.log('2.1.316 (Claude Code)');
      else if(process.argv[2]==='update') console.log('Already up to date');
      else if(process.argv[2]==='auth') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'}));
      else {
        for await(const chunk of process.stdin) {}
        const args=process.argv.slice(2);
        const mcp=JSON.parse(args[args.indexOf('--mcp-config')+1]);
        const config=JSON.parse(fs.readFileSync(mcp.mcpServers.implementation.args[1],'utf8'));
        await executeTool(config,'write_file',{path:'src/a.js',content:'export const value = 2;'});
        if(${JSON.stringify(behavior)}!=='missing') await executeTool(config,'run_test',{id:'unit'});
        if(${JSON.stringify(behavior)}==='stale') await executeTool(config,'write_file',{path:'src/a.js',content:'export const value = 3;'});
        console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:{outcome:'implemented',evidence:'Edited and checked the export.'}}));
      }
    `);
    if (behavior === 'pass') {
      const result = await run(out, { claude: cli });
      assert.equal(result.status, 'pending_verification');
      assert.equal(result.cliStatus, 'success');
      assert.equal(result.implementation.integrated, false);
      assert.deepEqual(result.implementation.changedFiles, [path.join('src', 'a.js')]);
      assert(result.implementation.tests[0].passed);
      await assert.rejects(run(out, { claude: cli, escalate: true, reason: 'More' }), /escalation is disabled/);
    } else await assert.rejects(run(out, { claude: cli }), /Required tests/);
    assert.equal(fs.readFileSync(path.join(f.root, 'src', 'a.js'), 'utf8'), 'export const value = 1;');
    assert(fs.existsSync(path.join(out, 'attempt-1', 'changes.json')));
  }
});

test('automatic update runs before auth and model, and failures block both', async t => {
  const f = fixture(t);
  for (const failUpdate of [false, true]) {
    const out = path.join(f.base, failUpdate ? 'failed-update' : 'updated');
    prepare(f.request, out, f.env);
    const cli = path.join(f.base, `update-${failUpdate}.mjs`);
    const log = path.join(f.base, `calls-${failUpdate}.jsonl`);
    fs.writeFileSync(cli, `
      import fs from 'node:fs';
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv[2])+'\\n');
      if(process.argv[2]==='--version') console.log('2.1.316');
      else if(process.argv[2]==='update') { console.log('Update checked'); process.exit(${failUpdate ? 1 : 0}); }
      else if(process.argv[2]==='auth') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'}));
      else { process.stdin.resume(); process.stdin.on('end',()=>console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:{outcome:'reviewed',evidence:'OK',findings:[]}}))); }
    `);
    if (failUpdate) await assert.rejects(run(out, { claude: cli }), /automatic update failed/);
    else assert.equal((await run(out, { claude: cli })).claudeVersion, '2.1.316');
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls, failUpdate ? ['--version', 'update'] : ['--version', 'update', '--version', 'auth', '-p']);
    const update = JSON.parse(fs.readFileSync(path.join(out, 'attempt-1', 'update.json'), 'utf8'));
    assert.equal(update.status, failUpdate ? 'failed' : 'success');
  }
});

test('batch runs independent sessions with one preflight, bounded concurrency and partial results', async t => {
  const f = fixture(t);
  const server = new URL('../claude-delegate/scripts/implementation-server.mjs', import.meta.url).href;
  const cli = path.join(f.base, 'batch-claude.mjs');
  const log = path.join(f.base, 'batch-calls.jsonl');
  fs.writeFileSync(cli, `
    import fs from 'node:fs';
    import path from 'node:path';
    import { setTimeout } from 'node:timers/promises';
    import { executeTool } from ${JSON.stringify(server)};
    const base = ${JSON.stringify(f.base)};
    const log = event => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + '\\n');
    const [command, ...args] = process.argv.slice(2);
    if (command === '--version') { log({command}); console.log('2.1.316'); }
    else if (command === 'update') log({command});
    else if (command === 'auth') {
      log({command});
      console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'}));
    } else {
      let input = '';
      for await (const chunk of process.stdin) input += chunk;
      const { task } = JSON.parse(input);
      log({command:'start', task, cwd:process.cwd()});
      fs.writeFileSync(path.join(base, task + '.started'), '');
      const waitForStart = async dependency => {
        const until = Date.now() + 5000;
        while (!fs.existsSync(path.join(base, dependency + '.started'))) {
          if (Date.now() > until) throw new Error('Expected concurrent session: ' + dependency);
          await setTimeout(20);
        }
      };
      if (task === 'slow-review') await waitForStart('failing-review');
      if (task === 'implement') {
        await waitForStart('slow-review');
        const mcp = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
        const config = JSON.parse(fs.readFileSync(mcp.mcpServers.implementation.args[1], 'utf8'));
        await executeTool(config, 'write_file', {path:'src/a.js',content:'export const value = 2;'});
      }
      log({command:'finish', task});
      const structured_output = task === 'implement' ? {outcome:'implemented',evidence:'Updated the export.'} : {outcome:'reviewed',evidence:task,findings:[]};
      console.log(JSON.stringify({type:'result',subtype:'success',is_error:task==='failing-review',result:task,structured_output}));
    }
  `);
  const implementation = {
    mode: 'implement', architecture: 'Keep the module API.', acceptanceCriteria: 'Value is 2.',
    files: ['src/a.js'], allowedFiles: ['src/a.js'], tests: [],
  };
  const requests = ['slow-review', 'implement', 'failing-review', 'last-review'].map(id => ({
    id, request: { ...f.request, task: id, ...(id === 'implement' ? implementation : {}) },
  }));
  const output = await capture(process.execPath, [runner, 'delegate-batch', '--request', '-', '--claude', cli, '--concurrency', '2'],
    { cwd: f.root, env: { ...process.env, ...f.env, TMPDIR: f.base, TEMP: f.base, TMP: f.base } }, JSON.stringify({ requests }), 15000);
  assert.equal(output.code, 1, output.stderr);
  const result = JSON.parse(output.stdout);
  assert.equal(result.status, 'partial');
  assert.equal(result.concurrency, 2);
  assert.deepEqual(result.results.map(({ id, status }) => [id, status]), [
    ['slow-review', 'success'], ['implement', 'pending_verification'], ['failing-review', 'failed'], ['last-review', 'success'],
  ]);
  assert.match(output.stderr, /\[failing-review\] failed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(result.directory, 'result.json'), 'utf8')), result);
  assert.equal(JSON.parse(fs.readFileSync(result.updateFile, 'utf8')).status, 'success');
  const details = result.results.map(task => JSON.parse(fs.readFileSync(task.resultFile, 'utf8')));
  assert.equal(details[0].review, 'slow-review');
  assert.deepEqual(details[1].implementation.changedFiles, [path.join('src', 'a.js')]);
  assert.equal(details[1].implementation.integrated, false);
  assert.equal(details[2].status, 'failed');
  assert.equal(fs.readFileSync(path.join(f.root, 'src', 'a.js'), 'utf8'), 'export const value = 1;');

  const events = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.slice(0, 4).map(event => event.command), ['--version', 'update', '--version', 'auth']);
  const modelEvents = events.slice(4);
  let active = 0, peak = 0;
  for (const { command } of modelEvents) {
    assert(['start', 'finish'].includes(command), `Unexpected CLI call: ${command}`);
    active += command === 'start' ? 1 : -1;
    peak = Math.max(peak, active);
  }
  const starts = modelEvents.filter(event => event.command === 'start');
  assert.deepEqual(starts.map(event => event.task).sort(), requests.map(request => request.id).sort());
  assert.equal(new Set(starts.map(event => event.cwd)).size, requests.length);
  assert.equal(peak, 2);
  assert.equal(active, 0);
});

test('batch validates input before CLI calls and reports shared authentication failure', async t => {
  const f = fixture(t);
  const cli = path.join(f.base, 'batch-claude.mjs');
  const log = path.join(f.base, 'calls.log');
  fs.writeFileSync(cli, `
    import fs from 'node:fs';
    fs.appendFileSync(${JSON.stringify(log)}, process.argv[2] + '\\n');
    if (process.argv[2] === '--version') console.log('2.1.316');
    if (process.argv[2] === 'auth') console.log(JSON.stringify({loggedIn:false}));
  `);
  const options = { cwd: f.root, env: { ...process.env, ...f.env, TMPDIR: f.base, TEMP: f.base, TMP: f.base } };
  const args = [runner, 'delegate-batch', '--request', '-', '--claude', cli];
  const first = { id: 'a', request: f.request };
  const valid = { requests: [first, { ...first, id: 'b' }] };
  for (const [input, extra, message] of [
    [valid, ['--concurrency', '0'], /positive integer/],
    [{ requests: [first, first] }, [], /unique IDs/],
    [{ requests: [first, { id: 'invalid', request: {} }] }, [], /Cannot prepare batch request invalid/],
  ]) {
    const output = await capture(process.execPath, [...args, ...extra], options, JSON.stringify(input), 10000);
    assert.equal(output.code, 1);
    assert.match(output.stderr, message);
  }
  assert(!fs.existsSync(log));

  const output = await capture(process.execPath, args, options, JSON.stringify(valid), 10000);
  assert.equal(output.code, 1);
  const result = JSON.parse(output.stdout);
  assert.equal(result.status, 'failed');
  assert.equal(result.concurrency, 3);
  assert.match(result.error, /Subscription login/);
  assert.deepEqual(result.results.map(task => task.status), ['blocked', 'blocked']);
  assert(result.results.every(task => task.resultFile === null && !fs.existsSync(path.join(task.directory, 'attempt-1'))));
  assert.equal(fs.readFileSync(log, 'utf8'), '--version\nupdate\n--version\nauth\n');
});

function orchestrationFixture(t, modelScript) {
  const f = fixture(t);
  const cli = path.join(f.base, 'orchestration-claude.mjs');
  const log = path.join(f.base, 'calls.log');
  fs.writeFileSync(cli, `
    import fs from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    const logFile = ${JSON.stringify(log)};
    const log = value => fs.appendFileSync(logFile, value + '\\n');
    const command = process.argv[2];
    log(command);
    if (command === '--version') console.log('2.1.316');
    else if (command === 'auth') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'}));
    else if (command === '-p') {
      let input = '';
      for await (const chunk of process.stdin) input += chunk;
      const packet = input.startsWith('/design ') ? { task:'design' } : JSON.parse(input);
      const finish = payload => console.log(JSON.stringify({type:'result',subtype:'success',...payload}));
      log('task:' + packet.task);
      ${modelScript}
    }
  `);
  const options = { cwd: f.root, env: { ...process.env, ...f.env, TMPDIR: f.base, TEMP: f.base, TMP: f.base } };
  const invoke = (args, input) => capture(process.execPath, [runner, ...args], options, JSON.stringify(input) ?? '', 15000);
  const batchArgs = ['delegate-batch', '--request', '-', '--claude', cli];
  const implementation = { ...f.request, mode: 'implement', architecture: 'Keep exports.', acceptanceCriteria: 'Value is 1.', allowedFiles: ['src/a.js'], tests: [] };
  return { ...f, runner, cli, log, options, invoke, batchArgs, implementation };
}

test('design verification publishes the matching snapshot verdict to supervision', async t => {
  const f = orchestrationFixture(t,'');
  fs.mkdirSync(f.out);
  const monitor = supervise(f.out,'design','test');
  monitor.finish({status:'pending_verification'});
  const design = {version:'v1',url:'https://claude.ai/artifact/test'};
  const data = JSON.stringify(design);
  fs.writeFileSync(path.join(f.out,'snapshot.json'),data);
  fs.writeFileSync(path.join(f.out,'result.json'),JSON.stringify({...design,snapshotHash:createHash('sha256').update(data).digest('hex')}));
  const result = await f.invoke(['design-verify','--run',f.out,'--request','-'],{version:'v1',status:'verified',evidence:'fixture'});
  assert.equal(result.code,0,result.stderr);
  assert.equal(current(f.out).status,'verified');
});

test('verification requires an explicit verdict and preserves earlier decisions in order', async t => {
  const f = orchestrationFixture(t, `
    finish({structured_output:{outcome:'already_satisfied',evidence:'The export already matches.'}});
  `);
  const output = await f.invoke(f.batchArgs, { requests: [{ id: 'implementation', request: f.implementation }] });
  assert.equal(output.code, 0, output.stderr);
  const batch = JSON.parse(output.stdout);
  assert.equal(batch.status, 'pending_verification');
  const [{ directory }] = batch.results;
  // Simulate a tray record without launching the user's actual viewer.
  f.options.env.LOCALAPPDATA = f.base;
  const file = path.join(directory,'supervision.json');
  const state = JSON.parse(fs.readFileSync(file));
  state.chatId = state.id;
  fs.writeFileSync(file, JSON.stringify(state));
  const tray = () => JSON.parse(fs.readFileSync(path.join(f.base,'ClaudeDelegate','activity','job-'+state.id+'.json')));
  const verify = payload => f.invoke(['verify', '--run', directory, '--request', '-'], payload);
  const status = async () => JSON.parse((await f.invoke(['status', batch.directory])).stdout);

  for (const invalid of [{ evidence: 'Missing status.' }, { status: 'failed', evidence: 'Invalid status.' }]) {
    const result = await verify(invalid);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /requires an explicit status/);
  }
  assert.equal((await status()).status, 'pending_verification');
  const accepted = await verify({ status: 'verified', evidence: 'Initial acceptance check passed.' });
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.equal(tray().status,'verified');
  assert.equal((await status()).status, 'success');

  const rejected = await verify({ status: 'rejected', evidence: 'Project verification found a failure.' });
  assert.equal(rejected.code, 1);
  const verdict = JSON.parse(rejected.stdout);
  assert.equal(tray().status,'rejected');
  assert.equal(tray().error,verdict.evidence);
  assert.equal(verdict.status, 'rejected');
  const snapshot = await status();
  assert.equal(snapshot.status, 'failed');
  assert.equal(snapshot.results[0].status, 'rejected');
  assert.equal(snapshot.results[0].error, verdict.evidence);
  assert.equal(snapshot.results[0].verificationFile, verdict.verificationFile);
  const previous = JSON.parse(accepted.stdout);
  assert.equal(JSON.parse(fs.readFileSync(previous.verificationFile, 'utf8')).evidence, previous.evidence);

  const concurrent = await Promise.all(['Recheck A.', 'Recheck B.'].map(evidence => verify({ status: 'verified', evidence })));
  assert(concurrent.every(result => result.code === 0));
  const written = concurrent.map(result => JSON.parse(result.stdout).verificationFile);
  assert.equal(new Set(written).size, 2);
  const history = fs.readdirSync(path.dirname(verdict.verificationFile)).sort();
  assert.deepEqual(history, ['1.json', '2.json', '3.json', '4.json']);
  assert.equal(path.basename(tray().verificationFile),'4.json');
  assert.equal(tray().error,null);
  assert.equal(path.basename((await status()).results[0].verificationFile), '4.json');
  fs.writeFileSync(file, JSON.stringify(state));
  const single = async () => JSON.parse((await f.invoke(['status',directory])).stdout);
  assert.equal((await single()).status,'verified');
  assert.equal(JSON.parse(fs.readFileSync(file)).status,'verified');
  fs.appendFileSync(path.join(directory,'attempt-1','changes.json'),' ');
  assert.equal((await single()).status,'pending_verification');
  assert.equal(tray().status,'pending_verification');
});

test('review reports distinguish complete zero findings, incomplete reviews, and blockers', async t => {
  const f = orchestrationFixture(t, `
    const schema = JSON.parse(process.argv[process.argv.indexOf('--json-schema') + 1]);
    if (!schema.required.includes('findings')) process.exit(9);
    if (packet.task === 'legacy-blocker') finish({result:'Blocked: missing implementation. No review was performed.'});
    else if (packet.task === 'unstructured') finish({result:'Finished without a structured report.'});
    else {
      const findings = packet.task === 'partial' ? ['P2 src/a.js:1 Wrong export.'] : [];
      finish({structured_output:{outcome:packet.task,evidence:'Review scope for ' + packet.task,findings}});
    }
  `);
  const makeBatch = tasks => f.invoke(f.batchArgs, { requests: tasks.map(id => ({ id, request: { ...f.request, task: id } })) });
  const blocked = await makeBatch(['legacy-blocker']);
  assert.equal(blocked.code, 1);
  const blockedBatch = JSON.parse(blocked.stdout);
  assert.equal(blockedBatch.status, 'failed');
  assert.equal(blockedBatch.results[0].status, 'blocked');
  assert.match(blockedBatch.results[0].error, /missing implementation/);

  const partial = await makeBatch(['partial']);
  assert.equal(partial.code, 1);
  assert.equal(JSON.parse(partial.stdout).status, 'partial');
  const mixed = await makeBatch(['reviewed', 'partial', 'blocked', 'unstructured']);
  assert.equal(mixed.code, 1);
  assert(mixed.stdout, mixed.stderr);
  const results = JSON.parse(mixed.stdout).results;
  assert.deepEqual(results.map(({ status, outcome, findingCount }) => [status, outcome, findingCount]), [
    ['success', 'reviewed', 0], ['partial', 'partial', 1], ['blocked', 'blocked', 0], ['failed', undefined, undefined],
  ]);
  const detail = JSON.parse(fs.readFileSync(results[1].resultFile, 'utf8'));
  assert.match(detail.review, /Wrong export/);
  assert.equal(detail.cliStatus, 'success');
});

function testEvidenceFixture(t) {
  const server = new URL('../claude-delegate/scripts/implementation-server.mjs', import.meta.url).href;
  return orchestrationFixture(t, `
    const { executeTool } = await import(${JSON.stringify(server)});
    const args = process.argv;
    const mcp = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
    const config = JSON.parse(fs.readFileSync(mcp.mcpServers.implementation.args[1], 'utf8'));
    await executeTool(config, 'write_file', {path:'src/a.js',content:'export const value = 2;'});
    for (const test of config.tests) await executeTool(config, 'run_test', {id:test.id});
    if (packet.task === 'rerun') await executeTool(config, 'run_test', {id:'first'});
    finish({structured_output:{outcome:'implemented',evidence:'Updated the staged export and ran the supplied tests.'}});
  `);
}

test('test evidence is invalidated by a later test that modifies the submitted files', async t => {
  const f = testEvidenceFixture(t);
  const readExport = 'const fs = require("node:fs"); const file = "src/a.js";';
  const check = value => ({ id: 'first', command: process.execPath, args: ['-e', `${readExport} if (!fs.readFileSync(file, "utf8").includes("${value}")) process.exit(1);`] });
  const mutate = { id: 'mutator', command: process.execPath, args: ['-e', `${readExport} fs.writeFileSync(file, "export const value = 3;");`] };
  const request = { ...f.implementation, tests: [check(2), mutate] };
  const output = await f.invoke(['delegate', '--request', '-', '--claude', f.cli, '--out', f.out], request);
  assert.equal(output.code, 1);
  assert.match(output.stderr, /did not pass on the final workspace/);
  const attempt = path.join(f.out, 'attempt-1');
  const result = JSON.parse(fs.readFileSync(path.join(attempt, 'result.json'), 'utf8'));
  assert.deepEqual(result.implementation.tests.map(test => test.passed), [false, false]);
  const audit = fs.readFileSync(path.join(attempt, 'tools.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(audit[1].result.passed, true);
  assert.equal(audit[2].result.code, 0);
  assert.notEqual(audit[2].result.beforeHash, audit[2].result.afterHash);
  assert.equal(audit[2].result.afterHash, result.implementation.workspaceHash);
  const finalRun = await capture(process.execPath, check(2).args, { cwd: result.implementation.workspace }, '', 10000);
  assert.equal(finalRun.code, 1);

  const rerunOut = path.join(f.base, 'rerun');
  const rerun = await f.invoke(['delegate', '--request', '-', '--claude', f.cli, '--out', rerunOut], { ...request, task: 'rerun', tests: [check(3), mutate] });
  assert.equal(rerun.code, 1);
  const rerunResult = JSON.parse(fs.readFileSync(path.join(rerunOut, 'attempt-1', 'result.json'), 'utf8'));
  assert.deepEqual(rerunResult.implementation.tests.map(test => test.passed), [true, false]);
});

test('verbose passing tests keep separate logs without bloating the audit', async t => {
  const f = testEvidenceFixture(t);
  const tests = ['alpha', 'beta'].map(id => ({ id, command: process.execPath, args: ['-e', `process.stdout.write('${id[0]}'.repeat(2300000)); process.stderr.write('${id}');`] }));
  const output = await f.invoke(['delegate', '--request', '-', '--claude', f.cli, '--out', f.out], { ...f.implementation, tests });
  assert.equal(output.code, 0, output.stderr);
  const result = JSON.parse(output.stdout);
  assert.equal(result.status, 'pending_verification');
  for (const test of result.implementation.tests) {
    assert(test.passed);
    assert.equal(fs.statSync(test.stdoutFile).size, 2300000);
    assert.equal(fs.readFileSync(test.stderrFile, 'utf8'), test.id);
  }
  assert.notEqual(result.implementation.tests[0].stdoutFile, result.implementation.tests[1].stdoutFile);
  const audit = path.join(f.out, 'attempt-1', 'tools.jsonl');
  assert(fs.statSync(audit).size < 4096);
  const entries = fs.readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse);
  assert(entries.slice(1).every(({ result }) => !Object.hasOwn(result, 'stdout') && !Object.hasOwn(result, 'stderr') && result.beforeHash === result.afterHash));
});

test('structured implementation outcomes distinguish blockers, no-op work and Codex verification', async t => {
  const f = orchestrationFixture(t, `
    const schema = JSON.parse(process.argv[process.argv.indexOf('--json-schema') + 1]);
    if (!schema.properties.outcome.enum.includes('blocked')) process.exit(9);
    const evidence = packet.task === 'blocked' ? 'required context missing' : 'The original export already matches.';
    const structured_output = packet.task.startsWith('unstructured') ? undefined : {outcome:packet.task,evidence};
    const result = packet.task === 'unstructured-blocked' ? 'Blocked: required context missing' : 'Work summary';
    finish({result,structured_output});
  `);
  const output = await f.invoke(f.batchArgs, { requests: [
    { id: 'needs-context', request: { ...f.implementation, task: 'blocked' } },
    { id: 'check-existing', request: { ...f.implementation, task: 'already_satisfied', allowedFiles: ['other/b.js'] } },
    { id: 'invalid-claim', request: { ...f.implementation, task: 'implemented', files: ['new.js'], allowedFiles: ['new.js'] } },
    { id: 'legacy-text', request: { ...f.implementation, task: 'unstructured', files: ['other/new.js'], allowedFiles: ['other/new.js'] } },
  ] });
  assert.equal(output.code, 1, output.stderr);
  const batch = JSON.parse(output.stdout);
  assert.equal(batch.status, 'partial');
  const [blocked, candidate, bad, unstructured] = batch.results;
  assert.deepEqual(batch.results.map(task => task.status), ['blocked', 'pending_verification', 'failed', 'failed']);
  assert(batch.results.every(task => task.cliStatus === 'success'));
  assert.match(blocked.error, /required context missing/);
  assert.equal(candidate.outcome, 'already_satisfied');
  assert.match(bad.error, /disagrees with the observed file changes/);
  assert.match(unstructured.error, /structured implementation outcome/);
  const single = await f.invoke(['delegate', '--request', '-', '--claude', f.cli], { ...f.implementation, task: 'unstructured-blocked' });
  assert.equal(single.code, 1, single.stderr);
  assert.equal(JSON.parse(single.stdout).status, 'blocked');
  assert.match(JSON.parse(single.stdout).error, /required context missing/);
  const verify = (task, evidence, status = 'verified') => f.invoke(['verify', '--run', task.directory, '--request', '-'], { status, evidence });
  assert.match((await verify(blocked, 'Checked')).stderr, /pending verification/);
  assert.match((await verify(candidate, '')).stderr, /nonempty evidence/);
  const verified = await verify(candidate, 'Inspected the original export and checked the acceptance criteria.');
  assert.equal(verified.code, 0, verified.stderr);
  const record = JSON.parse(verified.stdout);
  assert.equal(record.status, 'verified');
  assert.equal(record.taskId, 'check-existing');
  const status = async () => JSON.parse((await f.invoke(['status', batch.directory])).stdout);
  assert.equal((await status()).results[1].status, 'verified');
  fs.appendFileSync(path.join(candidate.directory, 'attempt-1', 'changes.json'), '\n');
  assert.match((await verify(candidate, 'Checked')).stderr, /have changed/);
  assert.equal((await status()).results[1].status, 'pending_verification');
});

test('batch refuses normalized write collisions before starting Claude even with concurrency one', async t => {
  const f = orchestrationFixture(t, 'finish({result:"Unexpected model call"});');
  for (const [first, second] of [
    ['src/a.js', 'other/../src/a.js'],
    ['missing', 'missing/child.js'],
    ...(process.platform === 'win32' ? [['File.js', 'file.js']] : []),
  ]) {
    const requests = [first, second].map((file, index) => ({
      id: `writer-${index}`, request: { ...f.implementation, files: [file], allowedFiles: [file] },
    }));
    const output = await f.invoke([...f.batchArgs, '--concurrency', '1'], { requests });
    assert.equal(output.code, 1);
    assert.match(output.stderr, /Write conflict between writer-0 and writer-1/);
    assert.deepEqual(JSON.parse(output.stdout).results.map(task => task.status), ['blocked', 'blocked']);
  }
  assert(!fs.existsSync(f.log));
});

test('C10 account rejection stops queued work and lets an already-running worker finish', async t => {
  const f = orchestrationFixture(t, `
    if (packet.task === 'rejected') {
      const until = Date.now() + 5000;
      while (!fs.readFileSync(logFile, 'utf8').includes('task:in-flight')) {
        if (Date.now() > until) throw new Error('Expected in-flight task');
        await setTimeout(20);
      }
      finish({is_error:true,api_error_status:401,result:'Unauthorized'});
    } else if (packet.task === 'in-flight') {
      const until = Date.now() + 5000;
      const batchFile = process.env.DELEGATE_TEST_BATCH_FILE;
      while (!JSON.parse(fs.readFileSync(batchFile, 'utf8')).error) {
        if (Date.now() > until) throw new Error('Expected stopped dispatch');
        await setTimeout(20);
      }
      finish({structured_output:{outcome:'reviewed',evidence:'Review complete',findings:[]}});
    } else finish({result:'Unexpected model call'});
  `);
  f.options.env.DELEGATE_TEST_BATCH_FILE = path.join(f.out, 'result.json');
  const requests = ['rejected', 'in-flight', 'queued'].map(id => ({ id, request: { ...f.request, task: id } }));
  const output = await f.invoke([...f.batchArgs, '--concurrency', '2', '--out', f.out], { requests });
  assert.equal(output.code, 1, output.stderr);
  const result = JSON.parse(output.stdout);
  assert.equal(result.status, 'partial');
  assert.match(result.error, /credentials \(401\)/);
  assert.deepEqual(result.results.map(task => task.status), ['failed', 'success', 'blocked']);
  assert.equal(result.results[2].resultFile, null);
  assert(!fs.readFileSync(f.log, 'utf8').includes('task:queued'));
});

test('idle alert waits indefinitely and clears on real progress', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.out);
  const watcher = supervise(f.out,'review','wait');
  const worker = new EventEmitter();
  worker.pid = process.pid;
  watcher.spawned(worker);
  watcher.state.lastActivity -= idleMs + 100;
  assert.equal(watcher.stopped(),false);
  assert.equal(current(f.out).status,'idle');
  watcher.progress();
  watcher.stopped();
  assert.equal(current(f.out).status,'running');
  worker.emit('close');
  watcher.finish({status:'success'});
  assert.equal(classify({signal:'SIGTERM'},null),'process');
  assert.equal(classify({stderr:'ECONNRESET'},{api_error_status:401}),'auth');
  assert.equal(classify({stderr:'ECONNRESET'},null,{kind:'rate_limit'}),'rate_limit');
});

test('C09 only an early transient failure retries once and preserves both streams', async t => {
  const f = orchestrationFixture(t, `
    if (!process.argv.includes('stream-json')) process.exit(4);
    if (packet.task==='started') console.log(JSON.stringify({type:'assistant',message:'working'}));
    if (packet.task==='retry' && fs.readFileSync(logFile,'utf8').split('task:retry').length>2)
      finish({structured_output:{outcome:'reviewed',evidence:'ok',findings:[]}});
    else finish({is_error:true,api_error_status:503});
  `);
  const requests = ['retry','started','repeat'].map(id=>({id, request:{...f.request, task:id}}));
  const result = JSON.parse((await f.invoke(f.batchArgs,{requests})).stdout);
  assert.deepEqual(result.results.map(r=>r.retries),[1,0,1]);
  assert.deepEqual(result.unfinished,['started','repeat']);
  assert.equal(result.results[1].category,'service');
  for (const i of [0,1]) assert(fs.existsSync(path.join(result.results[0].directory,'attempt-1','stream-'+i+'.jsonl')));
});

test('stop preserves edits, recovery validates originals and carries changes to a separate run', async t => {
  const f = orchestrationFixture(t, `
    const config=JSON.parse(process.argv.filter((x,i)=>process.argv[i-1]==='--mcp-config').at(-1));
    const info=JSON.parse(fs.readFileSync(config.mcpServers.implementation.args[1]));
    const target=info.workspace+'/src/a.js';
    if (fs.readFileSync(target,'utf8')!=='partial edit') {
      fs.writeFileSync(target,'partial edit');
      console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'edited'},{type:'thinking',thinking:'private'}]}}));
      await setTimeout(9000);
    } else finish({structured_output:{outcome:'implemented',evidence:'Recovered edits',requestedFiles:[]}});
  `);
  const active = f.invoke(['delegate','--request','-','--out',f.out,'--claude',f.cli],f.implementation);
  const journal = path.join(f.out,'attempt-1','stream-0.jsonl');
  for (let end=Date.now()+6000; !fs.existsSync(journal); await delay(30)) assert(Date.now()<end);
  assert.equal((await f.invoke(['stop',f.out])).code,0);
  const stopped = JSON.parse((await active).stdout);
  assert.equal(stopped.status,'cancelled');
  assert.equal(stopped.category,'cancelled');
  assert.equal(stopped.implementation.changedFiles.length,1);
  const original = path.join(f.root,'src','a.js');
  const before = fs.readFileSync(original);
  fs.writeFileSync(original,'changed');
  await assert.rejects(recover(f.out,f.cli),/Source changed/);
  fs.writeFileSync(original,before);
  const resumed = await recover(f.out,f.cli);
  assert.equal(resumed.status,'pending_verification',resumed.error);
  assert.equal(resumed.recoveredFrom,f.out);
  assert.equal(JSON.parse(verifyFreshness(resumed.directory).packetText).priorUntrustedAssistantText,'edited');
  assert.deepEqual(fs.readFileSync(original),before);
  assert.equal(current(f.out).nextRun,resumed.directory);
  await assert.rejects(recover(f.out,f.cli),/Already resumed/);
});

test('batch status distinguishes a live runner from an interrupted task and never-started work', async t => {
  const f = orchestrationFixture(t, `
    if (packet.task === 'wait') {
      log('worker-pid:' + process.pid);
      const until = Date.now() + 8000;
      while (!fs.existsSync(process.env.DELEGATE_TEST_RELEASE) && Date.now() < until) await setTimeout(20);
      log('wait-finished');
    }
    finish({structured_output:{outcome:'reviewed',evidence:'Review complete',findings:[]}});
  `);
  const release = path.join(f.base, 'release');
  f.options.env.DELEGATE_TEST_RELEASE = release;
  const requests = ['first', 'wait', 'queued'].map(id => ({ id, request: { ...f.request, task: id } }));
  const child = spawn(process.execPath, [f.runner, ...f.batchArgs, '--concurrency', '1', '--out', f.out], { ...f.options, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  const closed = once(child, 'close');
  child.stdin.end(JSON.stringify({ requests }));
  const stateFile = path.join(f.out, 'result.json');
  const hasLog = entry => fs.existsSync(f.log) && fs.readFileSync(f.log, 'utf8').includes(entry);
  const workerIsAlive = () => {
    if (!hasLog('worker-pid:')) return false;
    const pid = Number(fs.readFileSync(f.log, 'utf8').match(/worker-pid:(\d+)/)[1]);
    try { process.kill(pid, 0); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  };
  try {
    for (let until = Date.now() + 5000; !hasLog('worker-pid:'); await delay(20)) assert(Date.now() < until, 'waiting worker never started');
    const active = await f.invoke(['status', f.out]);
    assert.equal(active.code, 0, active.stderr);
    assert.deepEqual(JSON.parse(active.stdout).results.map(task => task.status), ['success', 'running', 'queued']);
    assert(child.kill());
    await closed;
    const output = await f.invoke(['status', f.out]);
    assert.equal(output.code, 0, output.stderr);
    const interrupted = JSON.parse(output.stdout);
    assert.equal(interrupted.status, 'interrupted');
    const orphan = JSON.parse((await f.invoke(['status',interrupted.results[1].directory])).stdout);
    assert.equal(orphan.status,'interrupted');
    assert.deepEqual(interrupted.unfinished,['wait','queued']);
    assert.deepEqual(interrupted.results.map(task => task.status), ['success', 'interrupted', 'queued']);
    assert.equal(JSON.parse(fs.readFileSync(interrupted.results[0].resultFile, 'utf8')).review, 'Review complete');
    assert(interrupted.results[1].resultFile);
    assert.equal(interrupted.results[2].resultFile, null);
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(saved.status, 'running');
    // Simulate the gap between the final attempt write and publication in the batch summary.
    Object.assign(saved.results[0], { status: 'running', resultFile: null });
    fs.writeFileSync(stateFile, JSON.stringify(saved));
    const recovered = JSON.parse((await f.invoke(['status', f.out])).stdout);
    assert.equal(recovered.results[0].status, 'success');
    assert.equal(recovered.results[0].resultFile, interrupted.results[0].resultFile);
  } finally {
    child.kill();
    await closed;
    fs.writeFileSync(release, '');
    for (let until = Date.now() + 8000; workerIsAlive() && !hasLog('wait-finished') && Date.now() < until;) await delay(20);
  }
});

test('follow-up links to prior audit and stages current source with only the supplied handoff', t => {
  const f = fixture(t);
  const parent = prepare(f.request, f.out, f.env);
  const file = path.join(f.root, 'src', 'a.js');
  fs.writeFileSync(file, 'export const value = 3;');
  const request = { ...f.request, parentTaskId: parent.taskId, parentRun: f.out, handoff: 'The prior review asked about export compatibility.' };
  assert.throws(() => prepare({ ...request, parentTaskId: 'different' }, path.join(f.base, 'invalid'), f.env), /must match/);
  assert.throws(() => prepare({ ...request, handoff: '' }, path.join(f.base, 'invalid'), f.env), /nonempty handoff/);
  const child = path.join(f.base, 'follow-up');
  const manifest = prepare(request, child, f.env);
  assert.equal(manifest.parentRun, fs.realpathSync(f.out));
  assert.equal(manifest.parentTaskId, parent.taskId);
  const packet = JSON.parse(verifyFreshness(child).packetText);
  assert.equal(packet.handoff, request.handoff);
  assert.equal(packet.files[0].content, 'export const value = 3;');
  assert(!Object.hasOwn(packet, 'parentRun'));

  const oldBatch = path.join(f.base, 'old-batch');
  const oldTask = path.join(oldBatch, 'task-1');
  const { taskId, ...oldManifest } = prepare(f.request, oldTask, f.env);
  assert.equal(taskId, 'task-1');
  fs.writeFileSync(path.join(oldTask, 'manifest.json'), JSON.stringify(oldManifest));
  fs.writeFileSync(path.join(oldBatch, 'result.json'), JSON.stringify({ results: [{ id: 'review-api', directory: oldTask }] }));
  const legacyFollowUp = prepare({ ...request, parentRun: oldTask, parentTaskId: 'review-api' }, path.join(f.base, 'legacy-follow-up'), f.env);
  assert.equal(legacyFollowUp.parentTaskId, 'review-api');
});

test('missing file reports reach both task and batch results without expanding the staged files', async t => {
  const f = orchestrationFixture(t, `
    const schema = JSON.parse(process.argv[process.argv.indexOf('--json-schema') + 1]);
    if (!schema.required.includes('requestedFiles')) process.exit(2);
    const path = packet.task === 'invalid' ? '../secret' : 'src/caller.js';
    finish({structured_output:{outcome:packet.mode === 'review' ? 'partial' : 'blocked',
      evidence:'Caller needed', findings:[], requestedFiles:[{path,reason:'Check the call site'}]}});
  `);
  const requests = [f.request, f.implementation, {...f.request, task:'invalid'}].map((request, i) => ({id:'job-' + i, request}));
  const reply = await f.invoke(f.batchArgs, {requests});
  assert.equal(reply.code, 1, reply.stderr);
  const {results} = JSON.parse(reply.stdout);
  assert.deepEqual(results.map(r => r.status), ['partial', 'blocked', 'failed']);
  for (const task of results.slice(0, 2)) {
    const expected = [{path:'src/caller.js', reason:'Check the call site'}];
    assert.deepEqual(task.requestedFiles, expected);
    assert.deepEqual(JSON.parse(fs.readFileSync(task.resultFile)).requestedFiles, expected);
    assert.equal(JSON.parse(verifyFreshness(task.directory).packetText).files.length, 2);
  }
  assert.match(results[2].error, /relative file path/);
});

test('saved sessions fork from a completed parent within the same contract and use current files', async t => {
  const f = orchestrationFixture(t, `
    const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1];
    const id = option('--session-id');
    if (args.includes('--no-session-persistence') || !args.includes('--append-system-prompt')) process.exit(8);
    if (packet.handoff) {
      if (!args.includes('--fork-session') || option('--resume') !== packet.handoff ||
          !packet.files.some(f => f.content === 'updated source')) process.exit(9);
    }
    finish({session_id:id, structured_output:{outcome:'already_satisfied', evidence:'Checked latest snapshot', requestedFiles:[]}});
  `);
  const delegate = async (request, dir) => {
    const reply = await f.invoke(['delegate','--request','-','--out',dir,'--claude',f.cli], request);
    assert.equal(reply.code, 0, reply.stderr);
    return JSON.parse(reply.stdout);
  };
  const parent = await delegate({...f.implementation, sessionMode:'save'}, f.out);
  fs.writeFileSync(path.join(f.root, 'src/a.js'), 'updated source');
  const request = {...f.implementation, sessionMode:'resume', parentTaskId:parent.taskId, parentRun:f.out, handoff:parent.session.id};
  for (const change of [{task:'another task'}, {allowedFiles:['other/b.js']}, {authorization:'different'},
      {files:['src/a.js']}, {tests:[{id:'new',command:process.execPath,args:['--version']}]}]) {
    assert.throws(() => prepare({...request, ...change}, path.join(f.base,'invalid'), f.env), /scope changed/);
  }
  const [a,b] = await Promise.all(['a','b'].map(name => delegate(request, path.join(f.base,name))));
  for (const child of [a,b]) {
    assert.equal(child.session.parentId, parent.session.id);
    assert.notEqual(child.session.id, parent.session.id);
    assert.equal(child.status, 'pending_verification');
    assert.notEqual(child.implementation.workspace, parent.implementation.workspace);
  }
  assert.notEqual(a.session.id, b.session.id);
  const grandchild = await delegate({...request,parentTaskId:a.taskId,parentRun:a.directory,handoff:a.session.id}, path.join(f.base,'grandchild'));
  assert.equal(grandchild.session.parentId, a.session.id);
  fs.appendFileSync(path.join(f.root,'AGENTS.md'), 'New instruction');
  assert.throws(() => prepare(request, path.join(f.base,'invalid'), f.env), /scope changed/);
});

test('resume fails closed for legacy, unsaved and unconfirmed sessions', async t => {
  const f = orchestrationFixture(t, `finish({structured_output:{outcome:'reviewed', evidence:'done', findings:[]}});`);
  for (const mode of ['save','fresh']) {
    const dir = path.join(f.base, mode);
    const reply = await f.invoke(['delegate','--request','-','--out',dir,'--claude',f.cli], {...f.request,sessionMode:mode});
    assert.equal(reply.code, mode === 'save' ? 1 : 0);
    const result = JSON.parse(fs.readFileSync(path.join(dir,'attempt-1','result.json')));
    assert.equal(result.session, undefined);
    assert.throws(() => prepare({...f.request,parentRun:dir,parentTaskId:mode,handoff:'recheck',sessionMode:'resume'}, f.out, f.env), /no completed resumable/);
  }
});

test('Claude reset labels retain their time zone across midnight, New Year and DST', () => {
  for (const [label, checkedAt, expected] of [
    ['Dec 3, 9:10pm (Asia/Seoul)', '2026-12-03T08:30Z', '2026-12-03T12:10Z'],
    ['Jan 1, 12am (Asia/Seoul)', '2026-12-31T14:30Z', '2026-12-31T15:00Z'],
    ['12:10am (America/New_York)', '2026-07-02T03:30Z', '2026-07-02T04:10Z'],
    ['Nov 1, 1:30am (America/New_York)', '2026-11-01T05:50Z', '2026-11-01T06:30Z'],
    ['Dec 3, 12pm (Asia/Kathmandu)', '2026-12-03T05:00Z', '2026-12-03T06:15Z'],
  ]) assert.equal(claudeResetAt(label, checkedAt), Date.parse(expected) / 1000);
  for (const label of [null, 'unknown', 'Dec 3, 9pm (Unknown/Zone)', 'Feb 31, 3pm (UTC)']) {
    assert.equal(claudeResetAt(label, '2026-12-03T08:30Z'), null);
  }
});

test('usage reads the five-hour limit without updating or running a model turn', async t => {
  const f = fixture(t);
  const cli = path.join(f.base, 'usage-claude.mjs');
  const calls = path.join(f.base, 'usage-calls.jsonl');
  fs.writeFileSync(cli, `
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
    if (args[0] === 'auth') {
      console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'}));
    } else {
      console.log(JSON.stringify({type:'result',subtype:'success',num_turns:Number(process.env.USAGE_TEST_TURNS),result:process.env.USAGE_TEST_OUTPUT}));
    }
  `);
  const runUsage = (result, turns = 0) => capture(process.execPath, [runner, 'usage', '--claude', cli], {
    cwd: f.root,
    env: { ...process.env, ...f.env, TMPDIR: f.base, TEMP: f.base, TMP: f.base, USAGE_TEST_OUTPUT: result, USAGE_TEST_TURNS: String(turns) },
  }, '', 10000);

  const available = await runUsage('Current session: 23.5% used · resets Dec 3, 3:59pm (Asia/Seoul)\nCurrent week (all models): 80% used\nShowing last-known usage');
  assert.equal(available.code, 0, available.stderr);
  const result = JSON.parse(available.stdout);
  assert.deepEqual({ ...result, checkedAt: null }, {
    weekly: { usedPercentage: 80, resetAt: null },
    status: 'success', checkedAt: null, usedPercentage: 23.5, remainingPercentage: 76.5,
    resetLabel: 'Dec 3, 3:59pm (Asia/Seoul)', resetAt: claudeResetAt('Dec 3, 3:59pm (Asia/Seoul)', result.checkedAt), stale: true,
  });
  assert(Number.isFinite(Date.parse(result.checkedAt)));

  const absent = await runUsage('Current week (all models): 80% used');
  assert.equal(absent.code, 1);
  assert.equal(JSON.parse(absent.stdout).status, 'unavailable');
  assert(!Object.hasOwn(JSON.parse(absent.stdout), 'remainingPercentage'));

  const unexpectedTurn = await runUsage('Current session: 0% used', 1);
  assert.equal(unexpectedTurn.code, 1);
  assert.match(unexpectedTurn.stderr, /zero model turns/);

  const logged = fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(logged.map(args => args[0]), ['auth', '-p', 'auth', '-p', 'auth', '-p']);
  for (const args of logged.filter(args => args[0] === '-p')) {
    assert.equal(args.at(-1), '/usage');
    assert(args.includes('--restricted'));
    assert(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--output-format') + 1], 'json');
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert(args.includes('--no-session-persistence'));
    assert(!args.includes('--disable-slash-commands'));
  }
});

test('design requires a private artboard upload to the intended canvas', () => {
  const url = 'https://claude.ai/artifact/example';
  const events = [
    { message: { content: [
      { type: 'tool_use', id: 'create', name: 'mcp__claude-artifacts__create_from_type' },
      { type: 'tool_result', tool_use_id: 'create', content: [{ type: 'text', text: JSON.stringify({ url }) }] }
    ] } }
  ];
  assert.deepEqual(designOutcome(events), { url, status: 'blocked' });
  const input = { files: [{ as: 'project/canvas.json' }, { as: 'project/Home.dc.html' }] };
  const upload = { message: { content: [
    { type: 'tool_use', id: 'upload', name: 'mcp__claude-artifacts__publish_files', input },
    { type: 'tool_result', tool_use_id: 'upload', content: [
      { type: 'text', text: JSON.stringify({ url, version: 'v2', read: 'owner' }) }
    ] }
  ] } };
  assert.equal(designOutcome([...events, upload]).status, 'pending_verification');
  assert.equal(designOutcome([upload], url).status, 'pending_verification');
  assert.equal(designOutcome([upload], url + '-other').status, 'blocked');
  input.files.pop();
  assert.equal(designOutcome([...events, upload]).status, 'blocked');
});

test('C10 quota pauses queued work and asks for a decision without treating every 429 as exhaustion', async t => {
  const f = orchestrationFixture(t, "finish({is_error:true,api_error_status:429,result:\"You've hit your 5-hour limit · resets 6pm (Asia/Seoul)\"});");
  const requests = ['first','pending'].map(id=>({ id, request:{...f.request, task:id} }));
  const output = await f.invoke([...f.batchArgs,'--concurrency','1','--out',f.out], {requests});
  const state = JSON.parse(output.stdout);
  assert.equal(output.code,1);
  assert.equal(state.decision.requiresUserDecision,true);
  assert.equal(state.decision.kind,'quota');
  assert.equal(state.decision.resetLabel,'6pm (Asia/Seoul)');
  assert.deepEqual(state.decision.unfinished,['first','pending']);
  assert.equal(state.results[1].resultFile,null);
  assert(!fs.readFileSync(f.log,'utf8').includes('task:pending'));
  assert.equal(usageDecision({api_error_status:429}).kind,'rate_limit');
  const reset = label => usageDecision({api_error_status:429,result:'weekly limit reached · resets '+label},'','2026-12-21T00:00:00Z');
  assert.equal(reset('2026-12-21T04:00:00Z').resetAt,Date.parse('2026-12-21T04:00:00Z')/1000);
  assert.equal(reset('2026-13-21T04:00:00Z').resetLabel,null);
  assert.equal(reset('18:00 UTC').resetAt,Date.parse('2026-12-21T18:00:00Z')/1000);
});

test('interrupted creation retains its canvas and original count across repeated staging', async t => {
  const url = 'https://claude.ai/artifact/interrupted';
  const f = orchestrationFixture(t,`
    console.log(JSON.stringify({message:{content:[{type:'tool_use',id:'a',name:'mcp__claude-artifacts__create_from_type'}]}}));
    console.log(JSON.stringify({message:{content:[{type:'tool_result',tool_use_id:'a',content:[{type:'text',text:JSON.stringify({url:'${url}'})}]}]}}));
    console.log('x'.repeat(4300000));
  `);
  const run = await f.invoke(['design','--request','-','--claude',f.cli,'--out',f.out],{authorization:'create',brief:'mock',count:3});
  const result = JSON.parse(run.stdout);
  assert.equal(result.error,'output-limit');
  assert.equal(result.url,url);
  const work = path.join(f.out,'work');
  const staged = fs.mkdtempSync(path.join(work,'artboards-'));
  for (const dir of [work,staged]) fs.writeFileSync(path.join(dir,'A.dc.html'),'same');
  const next = fs.mkdtempSync(path.join(f.base,'next-'));
  const plan = designPlan({resumeRun:f.out},next);
  assert.equal(plan.target,url);
  assert.equal(plan.count,3);
  assert.equal(fs.readFileSync(path.join(next,'A.dc.html'),'utf8'),'same');
  assert.throws(()=>designPlan({resumeRun:f.out,count:1},next),/count/);
});

test('design analysis does not pass project text or read outside the selected root', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root,'theme.css'),'.card {color:#abc123; gap:12px} /* private notes */');
  const {summary} = analyzeProject({root:f.root});
  assert.deepEqual(summary.colors,['#ABC123']);
  assert(!JSON.stringify(summary).includes('private'));
  assert.throws(()=>analyzeProject({root:f.root,files:['../theme.css']}));
});

test('versioned design keeps edits, checks counts and hands only the approved board to implementation', async t => {
  const f = fixture(t);
  const url = 'https://claude.ai/artifact/example';
  const board = 'Home.dc.html';
  const canvas = { boards:{ [board]:{w:390,h:844} }, order:[board] };
  function publish(version, request, files, remote = request.version ?? 'blank') {
    const dir = path.join(f.base,version);
    const cwd = path.join(dir,'work');
    fs.mkdirSync(cwd,{recursive:true});
    const plan = designPlan(request,cwd);
    const entries = Object.entries(files).map(([name,content])=>{
      const local = path.join(cwd,name);
      if (plan.restore) assert.equal(fs.readFileSync(local,'utf8'),content);
      else fs.writeFileSync(local,content);
      return {path:local,as:'project/'+name};
    });
    const parts = [];
    function tool(name,input,value) {
      parts.push({type:'tool_use',id:name,name:'mcp__claude-artifacts__'+name,input},
        {type:'tool_result',tool_use_id:name,content:[{type:'text',text:JSON.stringify(value)}]});
    }
    const identity = {url,slug:'slug',version:remote,read:'owner'};
    tool(plan.target ? 'get_artifact':'create_from_type',{},identity);
    if (plan.operation === 'sync') {
      const listed = entries.map(({as, path:file})=>({path:as,sha256:createHash('sha256').update(fs.readFileSync(file)).digest('hex')}));
      tool('list_files',{},{...identity,files:listed});
      for (const {as, path:file} of entries) {
        tool('read_file',{slug:'slug',path:as},{content:fs.readFileSync(file,'utf8')});
        if (as.endsWith('.html')) parts.at(-1).content[0].text = '<untrusted-document-abc123>'+fs.readFileSync(file,'utf8')+'</untrusted-document-abc123>';
        parts.at(-2).id = parts.at(-1).tool_use_id = as;
      }
    } else {
      tool('list_files',{},identity);
      tool('publish_files',{files:entries,mode:'patch',base_version:remote,slug:'slug'},{...identity,appliedOver:remote,version});
    }
    const result = {};
    finishDesign([{message:{content:parts}}],plan,dir,result);
    fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify(result));
    return dir;
  }
  const first = {'canvas.json':JSON.stringify(canvas),[board]:'original'};
  assert.throws(()=>publish('incomplete',{count:3},first),/Expected 3/);
  const parentRun = publish('v1',{count:1},first);
  const base = {parentRun,version:'v1',board};
  assert.throws(()=>publish('stale',{...base,operation:'revise'},{[board]:'overwrite'},'manual'),/changed/);
  const revised = publish('v2',{...base,operation:'revise'},{[board]:'approved'});
  const expanded = structuredClone(canvas);
  expanded.boards['B.dc.html'] = {w:390,h:844,x:450};
  expanded.order.push('B.dc.html');
  const variant = publish('v3',{parentRun:revised,version:'v2',operation:'append',board,count:1},
    {'canvas.json':JSON.stringify(expanded),'B.dc.html':'variation'});
  const synced = publish('manual',{operation:'sync',url,parentRun:variant},
    {'canvas.json':JSON.stringify(expanded),[board]:'user edit','B.dc.html':'variation'},'manual');
  const design = {run:synced,version:'manual',board};
  const request = {...f.request,mode:'implement',allowedFiles:['src/a.js'],tests:[],architecture:'Keep API',acceptanceCriteria:'Match selected design',design};
  assert.throws(()=>prepare(request,f.out,f.env));
  verifyDesign(synced,{version:'manual',status:'verified',evidence:'Browser review completed'});
  prepare(request,f.out,f.env);
  const {packetText} = verifyFreshness(f.out);
  assert.equal(JSON.parse(packetText).designReference.source,'user edit');
  assert(!packetText.includes('variation'));
  const restored = publish('v4',{parentRun:variant,version:'v3',board,operation:'restore',restoreRun:parentRun},{[board]:'original'});
  assert.deepEqual(designHistory(restored).map(item=>item.version),['v4','v3','v2','v1']);
  const moved = structuredClone(canvas);
  moved.boards[board].x = 45;
  const latest = publish('moved',{operation:'sync',url,parentRun:synced},
    {'canvas.json':JSON.stringify(moved),[board]:'user edit'},'moved');
  assert.deepEqual(designHistory(latest)[0].changes,{added:[],removed:['B.dc.html'],modified:[],layout:[board]});
  const source = 'a'.repeat(8191)+'😀'+'가'.repeat(180000);
  const big = publish('big',{parentRun:latest,version:'moved',board,operation:'revise'},{[board]:source});
  verifyDesign(big,{version:'big',status:'verified',evidence:'checked'});
  const out = path.join(f.base,'handoff');
  prepare({...request,design:{run:big,version:'big',board}},out,f.env);
  const ref = JSON.parse(verifyFreshness(out).packetText).designReference;
  assert.equal(ref.source,undefined);
  const dir = path.join(out,'attempt-1');
  fs.mkdirSync(dir);
  const config = {designHash:ref.sha256,auditPath:path.join(dir,'tools.jsonl')};
  let offset=0, text='';
  while (offset!==null) {
    const part = await executeTool(config,'read_design',{offset});
    text += part.content;
    offset=part.nextOffset;
  }
  assert.equal(text,source);
  fs.appendFileSync(path.join(out,'design-source.html'),'changed');
  assert.throws(()=>verifyFreshness(out),/design has changed/);
  await assert.rejects(executeTool(config,'read_design',{}),/design has changed/);
});

test('C01-C08 implementation requests, conflicts and hard failures retain independent evidence', async t => {
  const server = new URL('../claude-delegate/scripts/implementation-server.mjs', import.meta.url).href;
  const f = orchestrationFixture(t, `
    const { executeTool } = await import(${JSON.stringify(server)});
    const mcp = JSON.parse(process.argv[process.argv.indexOf('--mcp-config') + 1]);
    const config = JSON.parse(fs.readFileSync(mcp.mcpServers.implementation.args[1], 'utf8'));
    const schema = JSON.parse(process.argv[process.argv.indexOf('--json-schema') + 1]);
    if (!schema.required.includes('followUpActions') || !schema.required.includes('warnings')) process.exit(2);
    const id = packet.task;
    if (id !== 'C04') for (const file of config.allowedFiles)
      await executeTool(config, 'write_file', {path:file,content:'edited'});
    if (id === 'C08') fs.writeFileSync(config.workspace + '/outside.txt', 'invalid');
    if (id === 'C06') await executeTool(config, 'run_test', {id:'required'});
    const outcome = id === 'C03' ? 'partial' : id === 'C04' ? 'blocked' : 'implemented';
    const requestedFiles = ['C03','C04','C06','C07','C08'].includes(id) ? [{path:'src/input.js',reason:'Check input'}] : [];
    const action = (type,path) => ({type,path,reason:'Integration',owner:'codex'});
    const followUpActions = id === 'C01' ? [action('generate_file','project/apps/web/pnpm-lock.yaml')]
      : id === 'C02' ? [action('optional_reference','spec.md'),action('optional_reference','docs.md')]
      : id === 'C05' ? [action('run_test','')] : [];
    finish({structured_output:{outcome,evidence:id,requestedFiles,
      ...(id === 'C07' ? {} : {followUpActions,warnings:id === 'C02' ? ['Optional'] : []})}});
  `);
  const requests = Array.from({length:8}, (_,i) => {
    const id = 'C0' + (i+1);
    const files = Array.from({length:i ? 1 : 17}, (_,n) => id + '-' + n + '.js');
    const tests = i === 5 ? [{id:'required',command:process.execPath,args:['-e','process.exit(1)']}] : [];
    return {id, request:{...f.implementation,task:id,files,allowedFiles:files,tests}};
  });
  const output = await f.invoke(f.batchArgs,{requests});
  assert.equal(output.code,1,output.stderr);
  const batch = JSON.parse(output.stdout);
  const tasks = batch.results;
  assert.deepEqual(tasks.map(t=>t.status),['pending_verification','pending_verification','partial','blocked',
    'pending_verification','failed','needs_assessment','failed']);
  assert(tasks.every(t=>t.cliStatus === 'success' && t.integrated === false));
  assert.equal(batch.followUpCount,4);
  assert.deepEqual(batch.failureCounts,{partial:1,blocked:1,required_test:1,report_conflict:1,workspace_validation:1});
  const detail = i => JSON.parse(fs.readFileSync(tasks[i].resultFile));
  assert.equal(detail(0).implementation.changedFiles.length,17);
  assert.equal(tasks[0].followUpActions[0].path,'project/apps/web/pnpm-lock.yaml');
  assert.deepEqual(tasks[1].warnings,['Optional']);
  assert.equal(tasks[4].followUpActions[0].type,'run_test');
  for (const i of [5,6,7]) assert.deepEqual(tasks[i].warnings,['REPORT_CONFLICT']);
  assert.equal(detail(6).rawReport.outcome,'implemented');
  for (const i of [2,5,6]) assert.equal(JSON.parse(fs.readFileSync(detail(i).implementation.changesFile)).length,1);
  const status = async directory => JSON.parse((await f.invoke(['status',directory])).stdout);
  assert.equal((await status(tasks[0].directory)).followUpCount,1);
  assert.equal((await status(tasks[6].directory)).warning,'REPORT_CONFLICT');
  const verify = (i,extra) => f.invoke(['verify','--run',tasks[i].directory,'--request','-'],
    {status:'verified',evidence:'Project checks passed',...extra});
  const assessment = {nonBlockingFiles:['src/input.js'],assessment:'Optional reference only'};
  for (const i of [2,3,5,7]) assert.equal((await verify(i,assessment)).code,1);
  assert.equal((await verify(6,{})).code,1);
  assert.equal((await verify(6,{...assessment,nonBlockingFiles:[]})).code,1);
  assert.equal((await verify(6,assessment)).code,0);
  const updated = await status(batch.directory);
  assert.equal(updated.results[6].status,'verified');
  assert.equal((await status(tasks[6].directory)).status,'verified');
  fs.appendFileSync(detail(6).implementation.changesFile,' ');
  assert.equal((await status(tasks[6].directory)).status,'needs_assessment');
  assert.equal((await status(batch.directory)).results[6].status,'needs_assessment');
  assert.equal(updated.failureCounts.report_conflict,undefined);
  const child = {...f.implementation,parentTaskId:'C02',parentRun:tasks[1].directory,handoff:'Check docs only',followUpIndexes:[1]};
  const out = path.join(f.base,'selected');
  prepare(child,out,f.env);
  assert.deepEqual(JSON.parse(verifyFreshness(out).packetText).selectedActions,[tasks[1].followUpActions[1]]);
  assert.throws(()=>prepare({...child,followUpIndexes:[2]},out+'bad',f.env),/followUpIndexes/);
  assert.equal(fs.readFileSync(f.log,'utf8').split('task:').length-1,8);
});

test('invalid follow-up paths and malformed warnings cannot reach verification', async t => {
  const f = orchestrationFixture(t, `
    const action = {type:'generate_file',path:'../outside',reason:'Generate',owner:'codex'};
    finish({structured_output:{outcome:'already_satisfied',evidence:'Checked',
      ...(packet.task === 'path' ? {followUpActions:[action]} : {warnings:[null]})}});
  `);
  const requests = ['path','warning'].map(id => ({id,request:{...f.implementation,task:id,files:[id],allowedFiles:[id]}}));
  const output = await f.invoke(f.batchArgs,{requests});
  assert.equal(output.code,1);
  const batch = JSON.parse(output.stdout);
  assert.deepEqual(batch.failureCounts,{invalid_report:2});
  assert(batch.results.every(task => task.status === 'failed'));
  assert.match(batch.results[0].error,/relative file path/);
  assert.match(batch.results[1].error,/warnings/);
});
