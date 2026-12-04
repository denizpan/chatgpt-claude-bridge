// Köprünün dört kaydının aynı posta kutusunu gösterdiğini ölçer. Bir şey değiştirmez, mesaj göndermez.
//
//   node kontrol.mjs
//
// Karşılaştırılanlar:
//   1. Santral'in izlediği kutu            (config.json)
//   2. Santral'in uyandırdığı Claude       (claude-bridge.mcp.json)
//   3. Claude, bütün projeler              (~/.claude.json, kullanıcı kapsamı)
//   4. Codex / ChatGPT, bütün sohbetler    (`codex mcp get`)
// Dördünde de sunucu adı, proje etiketi, eşleşme etiketi ve veritabanı yolu aynı olmalı. Biri farklıysa
// o taraf başka bir kutuya yazar ve hiçbir hata görünmez; bu betik o durumda 1 ile çıkar.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_SERVER, loadConfig, resolveCodexExe } from './santral.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig();
const norm = (file) => path.resolve(String(file ?? '')).toLowerCase();
const rows = [];
const problems = [];

function add(where, entry, actor) {
  if (!entry) { rows.push({ where, durum: 'KAYIT YOK' }); problems.push(`${where}: "${BRIDGE_SERVER}" adlı kayıt yok`); return; }
  const env = entry.env ?? {};
  const row = { where, proje: env.BRIDGE_PROJECT, eslesme: env.BRIDGE_SESSION, db: env.BRIDGE_DB, taraf: env.BRIDGE_ACTOR, sunucu: path.basename(String(entry.args?.[0] ?? '')) };
  rows.push(row);
  if (env.BRIDGE_PROJECT !== cfg.project) problems.push(`${where}: proje etiketi "${env.BRIDGE_PROJECT}", beklenen "${cfg.project}"`);
  if (env.BRIDGE_SESSION !== cfg.session) problems.push(`${where}: eşleşme etiketi farklı`);
  if (norm(env.BRIDGE_DB) !== norm(cfg.dbPath)) problems.push(`${where}: veritabanı yolu farklı (${env.BRIDGE_DB})`);
  if (env.BRIDGE_ACTOR !== actor) problems.push(`${where}: taraf "${env.BRIDGE_ACTOR}", beklenen "${actor}"`);
  if (!existsSync(String(entry.args?.[0] ?? ''))) problems.push(`${where}: server.mjs yolu bulunamadı (${entry.args?.[0]})`);
}

rows.push({ where: '1. Santral (config.json)', proje: cfg.project, eslesme: cfg.session, db: cfg.dbPath, taraf: 'iki taraf', sunucu: '-' });
if (!cfg.codex.allowMcpServers.includes(BRIDGE_SERVER)) problems.push(`config.json: codex.allowMcpServers içinde "${BRIDGE_SERVER}" yok; uyanan Codex köprüyü göremez`);

const wired = JSON.parse(readFileSync(path.join(HERE, 'claude-bridge.mcp.json'), 'utf8')).mcpServers ?? {};
add('2. Uyanan Claude (claude-bridge.mcp.json)', wired[BRIDGE_SERVER], 'claude');

let userScope;
try { userScope = JSON.parse(readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).mcpServers?.[BRIDGE_SERVER]; } catch { /* dosya okunamadıysa kayıt yok sayılır */ }
add('3. Claude, bütün projeler (~/.claude.json)', userScope, 'claude');

let codexEntry;
try {
  const got = JSON.parse(execFileSync(resolveCodexExe(cfg), ['mcp', 'get', BRIDGE_SERVER, '--json'], { encoding: 'utf8', windowsHide: true, timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] }));
  if (got.enabled === false) problems.push('4. Codex: kayıt var ama kapalı (enabled=false)');
  codexEntry = { env: got.transport?.env, args: got.transport?.args };
} catch { /* kayıt yok */ }
add('4. Codex / ChatGPT (codex mcp get)', codexEntry, 'codex');

console.log(`Sunucu adı: ${BRIDGE_SERVER}`);
for (const row of rows) {
  console.log(`\n${row.where}`);
  if (row.durum) { console.log(`   ${row.durum}`); continue; }
  console.log(`   proje=${row.proje}  eşleşme=${row.eslesme}  taraf=${row.taraf}`);
  console.log(`   db=${row.db}`);
}
console.log('');
if (problems.length) {
  console.log(`UYUŞMAZLIK (${problems.length}):`);
  for (const problem of problems) console.log(`  - ${problem}`);
  process.exit(1);
}
console.log('Dört kayıt da aynı posta kutusunu gösteriyor.');
