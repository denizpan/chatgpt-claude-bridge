#!/usr/bin/env node
// setup.mjs prints the registration values for this clone and can write the Santral's local files.
// It never writes outside this folder and never touches ~/.claude* or ~/.codex*.
//
//   node setup.mjs                 print the Claude Code command, the Codex config block and the chosen values
//   node setup.mjs --write-local   also write santral/config.json and santral/claude-bridge.mcp.json (this folder only)
//
// Options: --project <label>  --pair <label>  --db <absolute path>  --work-dir <absolute path>  --force  --help
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** MCP server name. It must match BRIDGE_SERVER in santral/santral.mjs. */
export const SERVER_NAME = 'agent-bridge';
export const ROOT = path.dirname(fileURLToPath(import.meta.url));

const LABEL = /^[A-Za-z0-9._-]{1,128}$/u;
const slash = (file) => path.resolve(file).replace(/\\/gu, '/');

/** Values already written by --write-local, or null. A later run then prints the same pair label. */
export function readLocalValues(root = ROOT) {
  try {
    const cfg = JSON.parse(readFileSync(path.join(root, 'santral', 'config.json'), 'utf8'));
    if ([cfg.dbPath, cfg.project, cfg.session, cfg.workDir].every((value) => typeof value === 'string' && value.trim())) {
      return { dbPath: cfg.dbPath, project: cfg.project, pair: cfg.session, workDir: cfg.workDir };
    }
  } catch { /* no local config yet */ }
  return null;
}

export function chooseValues({ root = ROOT, project, pair, dbPath, workDir, nodePath = process.execPath, local = readLocalValues(root) } = {}) {
  for (const [flag, value] of [['--db', dbPath], ['--work-dir', workDir]]) {
    if (value !== undefined && !path.isAbsolute(value)) throw new Error(`${flag} must be an absolute path`);
  }
  const values = {
    root: slash(root),
    nodePath: slash(nodePath),
    serverPath: slash(path.join(root, 'server.mjs')),
    dbPath: slash(dbPath ?? local?.dbPath ?? path.join(root, 'state', 'messages.sqlite')),
    project: project ?? local?.project ?? 'default',
    pair: pair ?? local?.pair ?? randomUUID(),
    workDir: slash(workDir ?? local?.workDir ?? path.join(root, 'workspace')),
    pairSource: pair ? 'option' : local?.pair ? 'local' : 'new',
  };
  // Do the printed values equal the ones --write-local stored earlier? 'none' when nothing is stored yet,
  // 'unreadable' when the two local files are not both there and complete (half-written, edited by hand, or one deleted).
  const present = ['config.json', 'claude-bridge.mcp.json'].filter((name) => existsSync(path.join(root, 'santral', name))).length;
  values.stored = !local ? (present ? 'unreadable' : 'none')
    : present < 2 ? 'unreadable'
    : slash(local.dbPath) === values.dbPath && slash(local.workDir) === values.workDir
      && local.project === values.project && local.pair === values.pair ? 'same' : 'different';
  for (const key of ['project', 'pair']) {
    if (!LABEL.test(values[key])) throw new Error(`--${key} may contain only letters, digits, dot, underscore and hyphen (1 to 128 characters)`);
  }
  if (values.dbPath.startsWith('//')) throw new Error('The database must be on a local disk, not a network share');
  for (const key of ['nodePath', 'serverPath', 'dbPath', 'workDir']) {
    if (values[key].includes('"')) throw new Error(`A path contains a double quote and cannot be printed safely: ${values[key]}`);
  }
  return values;
}

export function bridgeEnv(values, actor) {
  return {
    BRIDGE_ACTOR: actor,
    BRIDGE_PROJECT: values.project,
    BRIDGE_SESSION: values.pair,
    BRIDGE_DB: values.dbPath,
    BRIDGE_DELIVERY: 'manual',
  };
}

const quote = (text) => (/\s/u.test(text) ? `"${text}"` : text);

/** One command for PowerShell, cmd or a POSIX shell. It registers the server for the user, in every project. */
export function claudeAddCommand(values) {
  const env = Object.entries(bridgeEnv(values, 'claude')).map(([key, value]) => `--env ${quote(`${key}=${value}`)}`).join(' ');
  // No "--" separator on purpose: Windows PowerShell drops it when `claude` is an npm shim (claude.ps1), and the
  // command then fails. The single-value options after the last --env end its value list, so the name, the node
  // path and the server path are read as positional arguments in PowerShell, cmd and POSIX shells alike.
  return `claude mcp add ${env} --transport stdio --scope user ${SERVER_NAME} ${quote(values.nodePath)} ${quote(values.serverPath)}`;
}

/** Block for ~/.codex/config.toml. Forward-slash paths in JSON string form are valid TOML basic strings. */
export function codexTomlBlock(values) {
  const env = bridgeEnv(values, 'codex');
  return [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${JSON.stringify(values.nodePath)}`,
    `args = [${JSON.stringify(values.serverPath)}]`,
    '',
    `[mcp_servers.${SERVER_NAME}.env]`,
    ...Object.keys(env).sort().map((key) => `${key} = ${JSON.stringify(env[key])}`),
  ].join('\n');
}

/** Fills the REPLACE_* placeholders of a JSON template and checks that the result is valid JSON. */
export function fillTemplate(text, values) {
  const fields = {
    REPLACE_NODE_PATH: values.nodePath,
    REPLACE_SERVER_PATH: values.serverPath,
    REPLACE_DB_PATH: values.dbPath,
    REPLACE_PROJECT: values.project,
    REPLACE_PAIR: values.pair,
    REPLACE_WORK_DIR: values.workDir,
  };
  let out = text;
  for (const [key, value] of Object.entries(fields)) out = out.replaceAll(key, JSON.stringify(value).slice(1, -1));
  if (/REPLACE_[A-Z_]+/u.test(out)) throw new Error('A template placeholder was left unfilled');
  JSON.parse(out);
  return out;
}

export function localFiles(values, root = ROOT) {
  const dir = path.join(root, 'santral');
  return [
    { file: path.join(dir, 'config.json'), text: fillTemplate(readFileSync(path.join(dir, 'config.example.json'), 'utf8'), values) },
    { file: path.join(dir, 'claude-bridge.mcp.json'), text: fillTemplate(readFileSync(path.join(dir, 'claude-bridge.mcp.example.json'), 'utf8'), values) },
  ];
}

const isInside = (root, file) => {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/** Writes the Santral's two local files inside the clone. Refuses to overwrite unless `force` is set. */
export function writeLocal(values, { root = ROOT, force = false } = {}) {
  const files = localFiles(values, root);
  for (const { file } of files) {
    if (!isInside(root, file)) throw new Error(`Refusing to write outside this folder: ${file}`);
    if (existsSync(file) && !force) throw new Error(`${path.relative(root, file)} already exists; pass --force to overwrite it`);
  }
  if (isInside(root, values.workDir)) mkdirSync(values.workDir, { recursive: true });
  else if (!existsSync(values.workDir)) throw new Error(`The work folder does not exist and is outside this folder, so it is not created: ${values.workDir}`);
  for (const { file, text } of files) writeFileSync(file, text, 'utf8');
  return files.map(({ file }) => file);
}

const indent = (text) => text.split('\n').map((line) => (line ? `  ${line}` : line)).join('\n');

export function render(values, { writing = false } = {}) {
  const pairNote = { new: 'new; use the output of this one run on both sides', local: 'read from santral/config.json', option: 'given with --pair' }[values.pairSource] ?? '';
  const custom = [
    values.dbPath !== `${values.root}/state/messages.sqlite` ? ` --db ${quote(values.dbPath)}` : '',
    values.workDir !== `${values.root}/workspace` ? ` --work-dir ${quote(values.workDir)}` : '',
  ].join('');
  const force = values.stored === 'different' || values.stored === 'unreadable' ? ' --force' : '';
  const storeCommand = `node setup.mjs --write-local${force} --project ${values.project} --pair ${values.pair}${custom}`;
  // The closing note says where the printed values stand against santral/config.json, the file the Santral reads.
  // `writing` is true only after the files were really written; main() writes before it prints.
  let keepNote;
  if (writing) {
    keepNote = 'This run stored these values in santral/config.json, which the Santral (the wake-up watcher) also reads.';
  } else if (values.stored === 'unreadable') {
    keepNote = `ATTENTION: the two local files in santral/ are not both there and complete (one is missing or holds no complete stored values). Storing these values writes both again:\n  ${storeCommand}`;
  } else if (values.stored === 'same') {
    keepNote = 'These values are the ones stored in santral/config.json, which the Santral (the wake-up watcher) also reads.';
  } else if (values.stored === 'different') {
    keepNote = `ATTENTION: these values differ from the ones stored in santral/config.json, which the Santral reads. If you register them, store them too (this overwrites the two local files):\n  ${storeCommand}`;
  } else if (values.pairSource === 'new') {
    keepNote = `Keep this pair label. Store it now, so that later runs and the Santral use the same values:\n  ${storeCommand}`;
  } else {
    keepNote = `To store these values for later runs and for the Santral (the wake-up watcher):\n  ${storeCommand}`;
  }
  return [
    'chatgpt-claude-bridge setup. Nothing outside this folder is changed.',
    '',
    'Values for this clone',
    `  folder   : ${values.root}`,
    `  database : ${values.dbPath}`,
    `  project  : ${values.project}`,
    `  pair     : ${values.pair}${pairNote ? `  (${pairNote})` : ''}`,
    `  node     : ${values.nodePath}`,
    '',
    '1. Claude Code: run this once in a terminal. It registers the server for your user, in every project.',
    `   If a server named ${SERVER_NAME} is already registered, remove it first: claude mcp remove ${SERVER_NAME} -s user`,
    '',
    indent(claudeAddCommand(values)),
    '',
    '2. Codex: add this block to ~/.codex/config.toml (on Windows: %USERPROFILE%\\.codex\\config.toml).',
    '',
    `   If the file already has a [mcp_servers.${SERVER_NAME}] block, replace it; do not add a second one.`,
    '',
    indent(codexTomlBlock(values)),
    '',
    '3. Open a NEW Claude Code session, and close and reopen the Codex app (or start a new Codex CLI session).',
    '   Sessions opened before the registration do not see the tools.',
    `   Check with: claude mcp get ${SERVER_NAME}   and   codex mcp get ${SERVER_NAME}`,
    '',
    keepNote,
  ].join('\n');
}

const USAGE = [
  'Usage: node setup.mjs [--write-local] [--force] [--project <label>] [--pair <label>] [--db <absolute path>] [--work-dir <absolute path>]',
  '',
  '  (no option)     print the Claude Code command, the Codex config block and the chosen values',
  '  --write-local   also write santral/config.json and santral/claude-bridge.mcp.json inside this folder',
  '  --force         let --write-local overwrite those two files',
  '  --project       mailbox label shared by both sides (default: default)',
  '  --pair          pair label shared by both sides (default: a new random label, or the one in santral/config.json)',
  '  --db            absolute path of the SQLite mailbox (default: <this folder>/state/messages.sqlite)',
  '  --work-dir      absolute folder the Santral starts woken sessions in (default: <this folder>/workspace)',
].join('\n');

export function parseArgs(argv) {
  const options = { writeLocal: false, force: false, help: false };
  const withValue = { '--project': 'project', '--pair': 'pair', '--db': 'dbPath', '--work-dir': 'workDir' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--write-local') options.writeLocal = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (withValue[arg]) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      options[withValue[arg]] = value;
      i += 1;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

export function main(argv, { root = ROOT, print = console.log } = {}) {
  const options = parseArgs(argv);
  if (options.help) { print(USAGE); return 0; }
  const values = chooseValues({ root, project: options.project, pair: options.pair, dbPath: options.dbPath, workDir: options.workDir });
  // Write first. If the write is refused, writeLocal throws and nothing is printed that claims the values were stored.
  const written = options.writeLocal ? writeLocal(values, { root, force: options.force }) : null;
  print(render(values, { writing: Boolean(written) }));
  if (written) {
    print('');
    print('Written inside this folder:');
    for (const file of written) print(`  ${slash(file)}`);
    print('Next: read santral/kurallar.md and make the rules your own, then start the Santral with: node santral/santral.mjs');
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`setup: ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
  }
}
