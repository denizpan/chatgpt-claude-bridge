// Tests for setup.mjs. Everything is written to temporary folders; nothing outside them is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROOT, SERVER_NAME, bridgeEnv, chooseValues, claudeAddCommand, codexTomlBlock, fillTemplate, localFiles, main, parseArgs,
  readLocalValues, render, writeLocal,
} from '../setup.mjs';
import { BRIDGE_SERVER, loadConfig } from '../santral/santral.mjs';
import { readConfig } from '../lib/config.mjs';

const SETUP = fileURLToPath(new URL('../setup.mjs', import.meta.url));
const slash = (file) => path.resolve(file).replace(/\\/gu, '/');
/** The way setup.mjs prints a path: in double quotes only when it holds a space. */
const shown = (file) => (/\s/u.test(slash(file)) ? `"${slash(file)}"` : slash(file));

/** A temporary "clone": only the two templates are copied into it. */
function fakeClone(t, name = 'bridge-setup-') {
  const root = mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'santral'));
  for (const file of ['config.example.json', 'claude-bridge.mcp.example.json']) {
    cpSync(path.join(ROOT, 'santral', file), path.join(root, 'santral', file));
  }
  return root;
}

test('default values point into the clone and use forward slashes', (t) => {
  const root = fakeClone(t);
  const values = chooseValues({ root });
  assert.equal(values.root, slash(root));
  assert.equal(values.serverPath, `${slash(root)}/server.mjs`);
  assert.equal(values.dbPath, `${slash(root)}/state/messages.sqlite`);
  assert.equal(values.workDir, `${slash(root)}/workspace`);
  assert.equal(values.project, 'default');
  assert.match(values.pair, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
  assert.equal(values.pairSource, 'new');
  for (const key of ['root', 'nodePath', 'serverPath', 'dbPath', 'workDir']) assert.ok(!values[key].includes('\\'), key);
  assert.notEqual(chooseValues({ root }).pair, values.pair, 'each run without local files makes a new pair label');
});

test('the server name is the one the Santral expects', () => {
  assert.equal(SERVER_NAME, BRIDGE_SERVER);
});

test('both sides get the same mailbox and differ only in the actor', (t) => {
  const values = chooseValues({ root: fakeClone(t), pair: 'pair-1', project: 'team-a' });
  const claude = bridgeEnv(values, 'claude');
  const codex = bridgeEnv(values, 'codex');
  assert.deepEqual({ ...claude, BRIDGE_ACTOR: 'x' }, { ...codex, BRIDGE_ACTOR: 'x' });
  assert.equal(claude.BRIDGE_ACTOR, 'claude');
  assert.equal(codex.BRIDGE_ACTOR, 'codex');
  // The core server accepts exactly these values.
  assert.equal(readConfig(claude).actor, 'claude');
  assert.equal(readConfig(codex).project, 'team-a');
  assert.equal(slash(readConfig(codex).dbPath), values.dbPath);
});

test('the Claude Code command registers at user scope and quotes paths with spaces', (t) => {
  const root = fakeClone(t, 'bridge setup with space ');
  const values = chooseValues({ root, pair: 'pair-1', nodePath: path.join(root, 'node dir', 'node.exe') });
  const command = claudeAddCommand(values);
  assert.ok(command.startsWith('claude mcp add --env '));
  assert.ok(command.includes(` --transport stdio --scope user ${SERVER_NAME} `));
  assert.ok(!command.includes(' -- '), 'no separator: Windows PowerShell drops it through the npm shim');
  for (const [key, value] of Object.entries(bridgeEnv(values, 'claude'))) {
    const pair = `${key}=${value}`;
    assert.ok(command.includes(/\s/u.test(pair) ? `--env "${pair}"` : `--env ${pair}`), key);
  }
  assert.ok(command.endsWith(` ${SERVER_NAME} "${values.nodePath}" "${values.serverPath}"`));
  // Every --env comes before the single-value options: --env takes several values, and the next option ends its
  // list, so the server name and the two paths after --scope are read as positional arguments.
  assert.ok(command.lastIndexOf('--env ') < command.indexOf('--transport stdio'));
  assert.ok(command.indexOf('--scope user') < command.indexOf(` ${SERVER_NAME} "`));
});

test('the Codex block is valid for the values and carries the codex actor', (t) => {
  const values = chooseValues({ root: fakeClone(t), pair: 'pair-1' });
  const block = codexTomlBlock(values);
  const lines = block.split('\n');
  assert.equal(lines[0], `[mcp_servers.${SERVER_NAME}]`);
  assert.equal(lines[1], `command = ${JSON.stringify(values.nodePath)}`);
  assert.equal(lines[2], `args = [${JSON.stringify(values.serverPath)}]`);
  assert.ok(lines.includes(`[mcp_servers.${SERVER_NAME}.env]`));
  assert.ok(lines.includes('BRIDGE_ACTOR = "codex"'));
  assert.ok(lines.includes(`BRIDGE_DB = ${JSON.stringify(values.dbPath)}`));
  assert.ok(lines.includes('BRIDGE_SESSION = "pair-1"'));
  assert.ok(lines.includes('BRIDGE_PROJECT = "default"'));
  assert.ok(lines.includes('BRIDGE_DELIVERY = "manual"'));
  assert.ok(!block.includes('\\'), 'no backslash that TOML would read as an escape');
});

test('bad input is refused', (t) => {
  const root = fakeClone(t);
  assert.throws(() => chooseValues({ root, pair: 'has space' }), /--pair/u);
  assert.throws(() => chooseValues({ root, project: 'a/b' }), /--project/u);
  assert.throws(() => chooseValues({ root, dbPath: 'relative.sqlite' }), /--db must be an absolute path/u);
  assert.throws(() => chooseValues({ root, workDir: 'relative' }), /--work-dir must be an absolute path/u);
  assert.throws(() => parseArgs(['--pair']), /needs a value/u);
  assert.throws(() => parseArgs(['--pair', '--force']), /needs a value/u);
  assert.throws(() => parseArgs(['--nope']), /Unknown option/u);
  assert.throws(() => fillTemplate('{"a": "REPLACE_SOMETHING_ELSE"}', chooseValues({ root })), /placeholder/u);
});

test('--write-local writes two files inside the clone and the Santral can load them', (t) => {
  const root = fakeClone(t);
  const values = chooseValues({ root, pair: 'pair-1' });
  const written = writeLocal(values, { root });
  assert.deepEqual(written.map((file) => path.relative(root, file).replace(/\\/gu, '/')), ['santral/config.json', 'santral/claude-bridge.mcp.json']);
  assert.ok(statSync(path.join(root, 'workspace')).isDirectory(), 'the default work folder is created inside the clone');

  const cfg = loadConfig(path.join(root, 'santral', 'config.json'));
  assert.equal(cfg.project, 'default');
  assert.equal(cfg.session, 'pair-1');
  assert.equal(slash(cfg.dbPath), values.dbPath);
  assert.equal(slash(cfg.workDir), values.workDir);
  assert.equal(cfg.claude.tools, 'Read,Glob,Grep');
  assert.equal(cfg.codex.sandbox, 'read-only');
  assert.deepEqual(cfg.codex.allowMcpServers, [BRIDGE_SERVER]);

  const wired = JSON.parse(readFileSync(path.join(root, 'santral', 'claude-bridge.mcp.json'), 'utf8')).mcpServers[SERVER_NAME];
  assert.deepEqual(wired.env, bridgeEnv(values, 'claude'));
  assert.deepEqual(wired.args, [values.serverPath]);
  assert.equal(wired.command, values.nodePath);

  // A later run reads the same values back, so both sides keep one pair label.
  assert.deepEqual(readLocalValues(root), { dbPath: values.dbPath, project: 'default', pair: 'pair-1', workDir: values.workDir });
  const again = chooseValues({ root });
  assert.equal(again.pair, 'pair-1');
  assert.equal(again.pairSource, 'local');
});

test('--write-local refuses to overwrite unless forced, and never creates a folder outside the clone', (t) => {
  const root = fakeClone(t);
  const values = chooseValues({ root, pair: 'pair-1' });
  writeLocal(values, { root });
  const before = readFileSync(path.join(root, 'santral', 'config.json'), 'utf8');
  assert.throws(() => writeLocal(chooseValues({ root, pair: 'pair-2', local: null }), { root }), /already exists; pass --force/u);
  assert.equal(readFileSync(path.join(root, 'santral', 'config.json'), 'utf8'), before, 'a refused run changes nothing');
  writeLocal(chooseValues({ root, pair: 'pair-2', local: null }), { root, force: true });
  assert.equal(loadConfig(path.join(root, 'santral', 'config.json')).session, 'pair-2');

  const other = fakeClone(t);
  const outside = path.join(os.tmpdir(), `bridge-setup-missing-${process.pid}-${Date.now()}`);
  assert.throws(() => writeLocal(chooseValues({ root: other, workDir: outside }), { root: other }), /outside this folder/u);
  assert.equal(existsSync(outside), false);
  assert.equal(existsSync(path.join(other, 'santral', 'config.json')), false, 'nothing is written when the run is refused');
});

test('main prints the values and writes only when asked', (t) => {
  const root = fakeClone(t);
  const lines = [];
  assert.equal(main(['--pair', 'pair-1'], { root, print: (line) => lines.push(line) }), 0);
  const text = lines.join('\n');
  assert.equal(text, render(chooseValues({ root, pair: 'pair-1' })));
  assert.ok(text.includes(claudeAddCommand(chooseValues({ root, pair: 'pair-1' }))));
  assert.ok(text.includes('BRIDGE_ACTOR = "codex"'));
  assert.equal(existsSync(path.join(root, 'santral', 'config.json')), false, 'the default run writes nothing');
  assert.equal(existsSync(path.join(root, 'workspace')), false);
  assert.equal(existsSync(path.join(root, 'state')), false);

  main(['--pair', 'pair-1', '--write-local'], { root, print: () => {} });
  assert.ok(existsSync(path.join(root, 'santral', 'config.json')));
  assert.ok(existsSync(path.join(root, 'santral', 'claude-bridge.mcp.json')));
});

test('the command line runs, points at this folder and leaves it unchanged', () => {
  const localConfig = path.join(ROOT, 'santral', 'config.json');
  const existedBefore = existsSync(localConfig);
  const result = spawnSync(process.execPath, [SETUP, '--pair', 'cli-test-pair'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`${slash(ROOT)}/server.mjs`));
  assert.ok(result.stdout.includes('BRIDGE_SESSION = "cli-test-pair"'));
  assert.equal(existsSync(localConfig), existedBefore);

  const bad = spawnSync(process.execPath, [SETUP, '--nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Unknown option/u);
});

test('the shipped templates hold placeholders only', () => {
  for (const file of ['config.example.json', 'claude-bridge.mcp.example.json']) {
    const text = readFileSync(path.join(ROOT, 'santral', file), 'utf8');
    JSON.parse(text);
    assert.ok(!/[A-Za-z]:[\\/]|\/home\/|\/Users\//u.test(text), `${file} must not contain a real path`);
  }
  // An unfilled template must not start anything: the Santral wants absolute paths, the server refuses REPLACE_ values.
  assert.throws(() => loadConfig(path.join(ROOT, 'santral', 'config.example.json')), /mutlak/u);
  assert.throws(() => readConfig({ BRIDGE_ACTOR: 'claude', BRIDGE_DB: path.resolve('x.sqlite'), BRIDGE_PROJECT: 'REPLACE_PROJECT', BRIDGE_SESSION: 'p' }), /unconfigured template value/u);
  const values = chooseValues({ root: ROOT, pair: 'pair-1', local: null });
  assert.equal(localFiles(values).length, 2);
});

test('the closing note says where the values stand against the stored ones', (t) => {
  const root = fakeClone(t);
  // Nothing stored yet: a new pair label comes with the command that stores it, without --force.
  const fresh = chooseValues({ root });
  assert.equal(fresh.stored, 'none');
  assert.ok(render(fresh).includes(`node setup.mjs --write-local --project default --pair ${fresh.pair}`));
  assert.ok(!render(fresh).includes('--force'));
  // A run that writes says so.
  assert.ok(render(fresh, { writing: true }).includes('This run stored these values in santral/config.json'));
  // Stored: a plain run prints the stored values and says they are the stored ones.
  main(['--pair', 'pair-1', '--write-local'], { root, print: () => {} });
  const same = chooseValues({ root });
  assert.equal(same.stored, 'same');
  assert.ok(render(same).includes('are the ones stored in santral/config.json'));
  // Stored, but another project or database is asked for: the note must not claim they are the stored values.
  for (const options of [{ project: 'other-project' }, { dbPath: path.join(root, 'elsewhere', 'box.sqlite') }]) {
    const other = chooseValues({ root, ...options });
    assert.equal(other.stored, 'different');
    const text = render(other);
    assert.ok(text.includes('ATTENTION: these values differ'));
    assert.ok(!text.includes('are the ones stored'));
    assert.ok(text.includes('node setup.mjs --write-local --force '));
  }
});

test('a refused write prints nothing that claims the values were stored', (t) => {
  const root = fakeClone(t);
  const first = [];
  assert.equal(main(['--pair', 'pair-1', '--write-local'], { root, print: (line) => first.push(line) }), 0);
  assert.ok(first.join('\n').includes('This run stored these values'), 'a successful write says so');
  const before = readFileSync(path.join(root, 'santral', 'config.json'), 'utf8');

  // Second write without --force, with another project: refused, and nothing is printed at all.
  const refused = [];
  assert.throws(() => main(['--write-local', '--project', 'other-project'], { root, print: (line) => refused.push(line) }), /already exists/u);
  assert.deepEqual(refused, []);
  assert.equal(readFileSync(path.join(root, 'santral', 'config.json'), 'utf8'), before, 'the stored values are untouched');

  // A work folder outside the clone that does not exist: refused as well, nothing printed, nothing changed.
  const outside = path.join(os.tmpdir(), `bridge-setup-missing-${Date.now()}`);
  const refusedOutside = [];
  assert.throws(() => main(['--write-local', '--force', '--work-dir', outside], { root, print: (line) => refusedOutside.push(line) }), /work folder/u);
  assert.deepEqual(refusedOutside, []);
  assert.equal(existsSync(outside), false);
  assert.equal(readFileSync(path.join(root, 'santral', 'config.json'), 'utf8'), before);
});

test('the store command carries custom paths, and a half-written local file asks for --force', (t) => {
  const root = fakeClone(t);
  // Nothing stored, custom database and work folder: the printed store command repeats both.
  const dbPath = path.join(root, 'elsewhere', 'box.sqlite');
  const workDir = path.join(root, 'work area');
  const custom = render(chooseValues({ root, pair: 'pair-1', dbPath, workDir }));
  assert.ok(custom.includes('To store these values for later runs'));
  // The temporary folder may or may not hold a space, so the expected form follows the path.
  assert.ok(custom.includes(` --db ${shown(dbPath)}`));
  assert.ok(custom.includes(` --work-dir "${slash(workDir)}"`), 'a path with a space is quoted');
  assert.ok(!custom.includes('--force'));
  // A path without a space is printed bare, wherever the temporary folder is.
  const bare = path.resolve('/bridge-no-space/box.sqlite');
  const bareText = render(chooseValues({ root, pair: 'pair-1', dbPath: bare }));
  assert.ok(bareText.includes(` --db ${slash(bare)}`));
  assert.ok(!bareText.includes(` --db "${slash(bare)}"`));

  // A local file that holds no complete values: not treated as "nothing stored".
  const incomplete = 'ATTENTION: the two local files in santral/ are not both there and complete';
  writeFileSync(path.join(root, 'santral', 'config.json'), '{ "project": "half" }', 'utf8');
  const broken = chooseValues({ root });
  assert.equal(broken.stored, 'unreadable');
  const text = render(broken);
  assert.ok(text.includes(incomplete));
  assert.ok(text.includes('node setup.mjs --write-local --force '));
  // The printed command, run as it stands, stores the values.
  assert.equal(main(['--write-local', '--force', '--project', broken.project, '--pair', broken.pair], { root, print: () => {} }), 0);
  assert.equal(chooseValues({ root }).stored, 'same');

  // One of the two files deleted: the stored values are not reported as complete either.
  rmSync(path.join(root, 'santral', 'claude-bridge.mcp.json'));
  const oneGone = chooseValues({ root });
  assert.equal(oneGone.stored, 'unreadable');
  assert.equal(oneGone.pair, broken.pair, 'the pair label is still read from config.json');
  assert.ok(render(oneGone).includes(incomplete));
  assert.ok(!render(oneGone).includes('are the ones stored'));
  assert.equal(main(['--write-local', '--force', '--project', oneGone.project, '--pair', oneGone.pair], { root, print: () => {} }), 0);
  assert.equal(existsSync(path.join(root, 'santral', 'claude-bridge.mcp.json')), true);
  assert.equal(chooseValues({ root }).stored, 'same');
});
