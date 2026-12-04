// Santral: Codex-Claude köprüsünün posta kutusunu izler; yeni mesaj gelince alıcı tarafı
// komut satırından uyandırır. Kendisi yapay zekâ değildir, boşta beklerken kullanım harcamaz.
//
//   node santral.mjs            sürekli çalışır (tek kopya)
//   node santral.mjs --status   çalışıyor mu, bekleyen mesaj var mı
//   node santral.mjs --stop     çalışan kopyayı durdurur (süren uyandırmayı keser)
//   node santral.mjs --pause    uyandırmayı duraklatır (mesajlar kutuda birikir)
//   node santral.mjs --resume   duraklatmayı kaldırır
//
// Köprünün kendi dosyalarına (server.mjs, lib/) dokunmaz; yalnız lib/mailbox.mjs'i kullanır.
import { spawn } from 'node:child_process';
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Mailbox } from '../lib/mailbox.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Uyandırılan oturumun ilk satırı: her zaman aynı iki etiket. */
export const LABELS = { claude: 'Incoming from Codex', codex: 'Incoming from Claude' };
export const SIDES = ['claude', 'codex'];
const BRIDGE_TOOLS = ['bridge_send', 'bridge_reply', 'bridge_inbox', 'bridge_read', 'bridge_history', 'bridge_status'];
/**
 * Köprünün MCP sunucu adı. Dört yerde aynı olmalı: Codex ayarı (`codex mcp get`), Claude kullanıcı ayarı
 * (`claude mcp get`), `claude-bridge.mcp.json` ve `config.json` içindeki `codex.allowMcpServers`.
 * Biri farklıysa uyandırılan oturum köprü araçlarını göremez; `node kontrol.mjs` bunu ölçer.
 */
export const BRIDGE_SERVER = 'agent-bridge';
/** Giriş süresi dolmuş bir komut satırı için yeniden deneme aralığı (dakika). */
export const AUTH_RETRY_MINUTES = 15;
/** Giriş hatası sayılmak için oturumun en çok bu kadar sürmüş olması gerekir. */
export const AUTH_FAILURE_MAX_MS = 60_000;

export function loadConfig(file = path.join(HERE, 'config.json')) {
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  for (const key of ['dbPath', 'project', 'session', 'workDir']) {
    if (typeof cfg[key] !== 'string' || !cfg[key].trim()) throw new Error(`config.json: ${key} eksik`);
  }
  if (!path.isAbsolute(cfg.dbPath) || !path.isAbsolute(cfg.workDir)) throw new Error('config.json: yollar mutlak olmalı');
  return {
    pollMs: 2000, runTimeoutMinutes: 20, maxWakesPerHour: 6, maxAttemptsPerMessage: 3, keepRunLogs: 60,
    ...cfg,
    claude: { tools: 'Read,Glob,Grep', maxBudgetUsdPerWake: 2, ...(cfg.claude ?? {}) },
    codex: {
      sandbox: 'read-only',
      allowMcpServers: [BRIDGE_SERVER],
      disableFeatures: ['apps', 'computer_use', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access'],
      ...(cfg.codex ?? {}),
    },
  };
}

/** İlk sözcüğü BİLGİ olan mesaj karşı tarafı uyandırmaz; yalnız kutuda durur. */
export function isInfoOnly(body) {
  const first = String(body ?? '').trimStart().split(/\r?\n/u, 1)[0].trim();
  // Yalnız büyük harfli BİLGİ: "Bilgi ver: ..." diye başlayan gerçek bir istek sessizce yutulmasın.
  return /^(BİLGİ|BILGI)(\s|:|-|–|—|$)/u.test(first);
}

export function buildWakePrompt({ side, messages, rules }) {
  const ids = messages.map((m) => m.id).join(', ');
  return [
    LABELS[side],
    '',
    `Bu oturumu Santral başlattı. Köprüde (${BRIDGE_SERVER}) sana gelen ${messages.length} yeni mesaj var.`,
    `Mesaj kimlikleri: ${ids}`,
    '',
    'Yapman gerekenler, bu sırayla:',
    '1. `bridge_inbox` ile okunmamış mesajları oku. Henüz okundu işaretleme.',
    '2. Bu mesaj daha önce yarıda kesilmiş bir denemeye ait olabilir. `bridge_history` ile yazışmaya ve',
    '   hedef dosyalara bak; zaten yapılmış işi ya da zaten gönderilmiş yanıtı tekrarlama.',
    '3. Mesajdaki isteği yalnız aşağıdaki kuralların izin verdiği ölçüde yerine getir.',
    '4. İşi teslim ediyorsan ya da karşı taraftan yeni bir şey istiyorsan `bridge_reply` ile yanıtla',
    '   (replyTo: ilgili mesajın kimliği, requestId: bu yanıta özel yeni bir değer).',
    '5. EN SON, iş bittikten sonra, yukarıdaki her mesajı `bridge_read` ile okundu işaretle.',
    '   Erken işaretlersen ve oturum yarıda kesilirse iş bir daha denenmez.',
    '6. Kapanışta ne yaptığını 3-8 satırla özetle. Bu özet kullanıcının okuduğu günlüğe yazılır;',
    '   kullanıcının karar vermesi gereken bir şey varsa özetin İLK satırına yaz.',
    '',
    'KURALLAR',
    rules.trim(),
  ].join('\n');
}

/**
 * Uyandırma, komut satırının girişi kapalı olduğu için mi başarısız oldu? (Ölçüldü 2026-12-04: `claude -p`
 * "Login expired · Run /login to sign in again" yazıp exit 1 verdi.) Bu durumda hata mesajda değil hesaptadır:
 * deneme hakkından düşülmez, mesajdan vazgeçilmez, giriş yapılana kadar seyrek aralıkla yeniden denenir.
 */
export function isAuthFailure(run) {
  // Yalnız hemen düşen oturum sayılır (gerçek olay 3 sn sürdü). Uzun süren ya da süre sınırına takılan bir oturumun
  // çıktısında bu sözcükler geçebilir (örneğin giriş sorununu konuşan bir mesaj); o sıradan başarısızlıktır,
  // yoksa aynı pahalı oturum sınırsız yeniden denenirdi.
  if (run?.timedOut || (run?.durationMs ?? 0) > AUTH_FAILURE_MAX_MS) return false;
  const text = `${run?.finalText ?? ''}\n${run?.error ?? ''}`;
  return /login expired|run \/login|not logged in|please log in|authentication_error|invalid api key|401 unauthorized/iu.test(text);
}

/**
 * Bir saatlik kayan pencerede taraf başına uyandırma sayısını sınırlar.
 * `stamps` ile önceki kayıtlar yüklenir, `onChange` ile diske yazılır; böylece yeniden başlatma sayacı sıfırlamaz.
 */
export function createRateLimiter({ maxPerHour, now = Date.now, stamps: initial = [], onChange = () => {} }) {
  const stamps = initial.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  const prune = () => { while (stamps.length && stamps[0] <= now() - 3_600_000) stamps.shift(); };
  return {
    allow() { prune(); return stamps.length < maxPerHour; },
    record() { prune(); stamps.push(now()); onChange([...stamps]); },
    count() { prune(); return stamps.length; },
    retryAt() { prune(); return stamps.length < maxPerHour ? now() : stamps[0] + 3_600_000; },
  };
}

/**
 * Bir taraf için tek tur: bekleyen mesajları sahiplen, alıcıyı uyandır, sonucu işle.
 * Dönen `outcome`: paused | idle | info-only | abandoned | busy-elsewhere | rate-limited | delivered | failed
 * `attempts`: mesaj kimliği → deneme sayısı. `maxAttempts` kez başarısız olan mesajdan vazgeçilir.
 * Başarısız turda `lost`: oturumun okundu işaretlediği, bu yüzden bir daha uyandırılamayacak mesajlar.
 */
export async function dispatchOnce({
  side, mailbox, runner, limiter, owner, leaseMs, rules, paused = () => false, attempts = new Map(), maxAttempts = 3,
}) {
  if (paused()) return { outcome: 'paused' };
  const pending = mailbox.pending({ limit: 20 });
  if (pending.length === 0) return { outcome: 'idle' };

  const claimed = pending.filter((m) => mailbox.claimDelivery({ id: m.id, owner, ttlMs: leaseMs }));
  if (claimed.length === 0) return { outcome: 'busy-elsewhere' };

  const info = claimed.filter((m) => isInfoOnly(m.body));
  const abandoned = claimed.filter((m) => !isInfoOnly(m.body) && (attempts.get(m.id) ?? 0) >= maxAttempts);
  const work = claimed.filter((m) => !info.includes(m) && !abandoned.includes(m));
  for (const m of [...info, ...abandoned]) mailbox.markDelivered({ id: m.id, owner });
  const extra = { infoIds: info.map((m) => m.id), abandonedIds: abandoned.map((m) => m.id) };
  if (work.length === 0) return { outcome: abandoned.length ? 'abandoned' : 'info-only', ids: [...extra.abandonedIds, ...extra.infoIds], ...extra };

  const ids = work.map((m) => m.id);
  const release = () => { for (const m of work) mailbox.releaseDelivery({ id: m.id, owner }); };
  if (!limiter.allow()) { release(); return { outcome: 'rate-limited', ids, retryAt: limiter.retryAt(), ...extra }; }
  limiter.record();
  for (const id of ids) attempts.set(id, (attempts.get(id) ?? 0) + 1);

  let run;
  try {
    run = await runner({ side, prompt: buildWakePrompt({ side, messages: work, rules }) });
  } catch (error) {
    run = { ok: false, error: error?.message ?? String(error) };
  }
  if (!run?.ok) {
    release();
    const auth = isAuthFailure(run);
    // Giriş kapalıyken yapılan deneme mesajın suçu değildir; deneme sayısı geri alınır ki mesajdan vazgeçilmesin.
    if (auth) for (const id of ids) { const n = (attempts.get(id) ?? 1) - 1; if (n > 0) attempts.set(id, n); else attempts.delete(id); }
    const stillPending = new Set(mailbox.pending({ limit: 100 }).map((m) => m.id));
    return { outcome: 'failed', ids, run, auth, retryIds: ids.filter((id) => stillPending.has(id)), lost: ids.filter((id) => !stillPending.has(id)), ...extra };
  }
  for (const m of work) {
    try { mailbox.markDelivered({ id: m.id, owner }); } catch { /* kira süresi dolduysa mesaj zaten okunmuştur */ }
    attempts.delete(m.id);
  }
  return { outcome: 'delivered', ids, run, ...extra };
}

// ---------------------------------------------------------------- gerçek çalıştırıcılar

/** Bu uygulamanın kendi ortam değişkenleri komut satırı Claude'un oturumunu bozuyor; alt süreçlere verilmez. */
export function cleanEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^(CLAUDE|ANTHROPIC)/iu.test(key)));
}

export function resolveClaudeExe(cfg) {
  const candidates = [
    cfg.claude.exe,
    path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
  ].filter(Boolean);
  const found = candidates.find((file) => existsSync(file));
  if (!found) throw new Error('claude.exe bulunamadı');
  return found;
}

/** Codex'in klasör adı sürümle değişiyor; her uyandırmada en yenisi aranır. */
export function resolveCodexExe(cfg) {
  if (cfg.codex.exe && existsSync(cfg.codex.exe)) return cfg.codex.exe;
  const root = path.join(process.env.LOCALAPPDATA ?? '', 'OpenAI', 'Codex', 'bin');
  const found = [];
  if (existsSync(root)) {
    for (const dir of readdirSync(root)) {
      const file = path.join(root, dir, 'codex.exe');
      if (existsSync(file)) found.push({ file, time: statSync(file).mtimeMs });
    }
  }
  found.sort((a, b) => b.time - a.time);
  const fallback = path.join(os.homedir(), '.codex', '.sandbox-bin', 'codex.exe');
  const exe = found[0]?.file ?? (existsSync(fallback) ? fallback : null);
  if (!exe) throw new Error('codex.exe bulunamadı');
  return exe;
}

const activeChildren = new Set();

const killTree = (child) => spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());

/** Durdurmada suren uyandirmalari keser; kac tane kesildigini dondurur. */
export function killActiveChildren() {
  const count = activeChildren.size;
  for (const child of activeChildren) killTree(child);
  return count;
}

/**
 * Santral'in açtığı Codex oturumunda izin listesi dışındaki bütün MCP bağlantılarını kapatan argümanlar.
 * Canlı site, kredi harcayan ve bilgisayarı kullanan bağlantılar böylece o oturumda hiç yüklenmez.
 */
export function mcpDisableArgs(names, allow) {
  const args = [];
  for (const name of names) {
    if (allow.includes(name)) continue;
    if (!/^[A-Za-z0-9_-]+$/u.test(name)) throw new Error(`Beklenmeyen MCP sunucu adı: ${name}`);
    args.push('-c', `mcp_servers.${name}.enabled=false`);
  }
  return args;
}

/**
 * Codex ayar dosyasında tanımlı MCP sunucu adları. Yalnız bunlar `-c mcp_servers.<ad>.enabled=false` ile
 * kapatılabiliyor (ölçüldü 2026-11-23); eklentilerle gelenler bu yolla kapanmıyor.
 */
export function codexConfigMcpNames(tomlText) {
  const names = [];
  for (const match of String(tomlText).matchAll(/^\[mcp_servers\.(?:"([^"\]]+)"|([A-Za-z0-9_-]+))\]\s*$/gmu)) names.push(match[1] ?? match[2]);
  return [...new Set(names)];
}

/** Santral'in açtığı Codex oturumunda kapatılacak Codex özellikleri için `--disable <ad>` argümanları. */
export function featureDisableArgs(features) {
  const args = [];
  for (const name of features ?? []) {
    if (!/^[a-z0-9_]+$/u.test(name)) throw new Error(`Beklenmeyen özellik adı: ${name}`);
    args.push('--disable', name);
  }
  return args;
}

function readCodexConfigMcpNames() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const names = codexConfigMcpNames(readFileSync(path.join(home, 'config.toml'), 'utf8'));
  if (names.length === 0) throw new Error('Codex ayar dosyasında MCP sunucusu bulunamadı');
  return names;
}

export function runChild(exe, args, { cwd, input, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(exe, args, { cwd, env: cleanEnv(), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    activeChildren.add(child);
    const keep = 512 * 1024;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-keep); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-keep); });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child); // Windows'ta alt süreç ağacını da kapat.
    }, timeoutMs);
    const done = (exitCode, error) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve({ exitCode, timedOut, stdout, stderr, error: error?.message, durationMs: Date.now() - started });
    };
    child.once('error', (error) => done(null, error));
    child.once('close', (code) => done(code));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export function createRunner(cfg, { runsDir }) {
  const timeoutMs = cfg.runTimeoutMinutes * 60_000;
  return async ({ side, prompt }) => {
    mkdirSync(runsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
    const base = path.join(runsDir, `${stamp}-${side}`);
    let result;
    let finalText = '';
    if (side === 'claude') {
      const args = [
        '-p', '--mcp-config', path.join(HERE, 'claude-bridge.mcp.json'), '--strict-mcp-config',
        '--tools', cfg.claude.tools,
        '--allowedTools', [...cfg.claude.tools.split(','), ...BRIDGE_TOOLS.map((t) => `mcp__${BRIDGE_SERVER}__${t}`)].join(','),
        '--permission-mode', 'acceptEdits', '--output-format', 'json', '--name', `Santral: ${LABELS.claude}`,
      ];
      if (cfg.claude.model) args.push('--model', cfg.claude.model);
      if (cfg.claude.maxBudgetUsdPerWake) args.push('--max-budget-usd', String(cfg.claude.maxBudgetUsdPerWake));
      for (const dir of cfg.claude.extraDirs ?? []) if (existsSync(dir)) args.push('--add-dir', dir);
      result = await runChild(resolveClaudeExe(cfg), args, { cwd: cfg.workDir, input: prompt, timeoutMs });
      try {
        const parsed = JSON.parse(result.stdout);
        finalText = String(parsed.result ?? '');
        if (parsed.is_error) result.exitCode = result.exitCode || 1;
      } catch { finalText = result.stdout.slice(-2000); }
    } else {
      const lastFile = `${base}-son-mesaj.txt`;
      const args = ['exec', '-s', cfg.codex.sandbox, '--skip-git-repo-check', '-C', cfg.workDir, '-o', lastFile];
      // Kullanıcının kendi Codex ayarında kabuğun ağ erişimi açık olabilir; Santral oturumlarında kapatılır (push ve yayın kabuktan çıkamasın).
      if (cfg.codex.shellNetwork !== true) args.push('-c', 'sandbox_workspace_write.network_access=false');
      if (cfg.codex.model) args.push('-m', cfg.codex.model);
      for (const dir of cfg.codex.extraDirs ?? []) if (existsSync(dir)) args.push('--add-dir', dir);
      const exe = resolveCodexExe(cfg);
      // Ayar dosyası okunamazsa oturum açılmaz (hata fırlar, uyandırma başarısız sayılır): korumasız çalıştırmaktansa beklet.
      args.push(...mcpDisableArgs(readCodexConfigMcpNames(), cfg.codex.allowMcpServers));
      // ChatGPT hesabının uygulama bağlantıları ile bilgisayar ve tarayıcı kullanımı.
      args.push(...featureDisableArgs(cfg.codex.disableFeatures));
      args.push('-');
      result = await runChild(exe, args, { cwd: cfg.workDir, input: prompt, timeoutMs });
      try { finalText = readFileSync(lastFile, 'utf8'); } catch { finalText = result.stdout.slice(-2000); }
    }
    writeFileSync(`${base}.log`, [
      `exit=${result.exitCode} timedOut=${result.timedOut} sure=${Math.round(result.durationMs / 1000)}sn${result.error ? ` hata=${result.error}` : ''}`,
      '--- son mesaj ---', finalText, '--- stdout (son kısım) ---', result.stdout.slice(-6000), '--- stderr (son kısım) ---', result.stderr.slice(-6000),
    ].join('\n'), 'utf8');
    pruneRuns(runsDir, cfg.keepRunLogs);
    return {
      ok: result.exitCode === 0 && !result.timedOut, exitCode: result.exitCode, timedOut: result.timedOut,
      durationMs: result.durationMs, finalText, error: result.error, logFile: `${base}.log`,
    };
  };
}

function pruneRuns(runsDir, keep) {
  const logs = readdirSync(runsDir).filter((name) => name.endsWith('.log')).sort();
  for (const name of logs.slice(0, Math.max(0, logs.length - keep))) {
    const stem = name.slice(0, -4);
    for (const file of readdirSync(runsDir)) if (file.startsWith(stem)) rmSync(path.join(runsDir, file), { force: true });
  }
}

// ---------------------------------------------------------------- süreç yönetimi

// Tek kopya güvencesi dosyayla değil adlandırılmış kanalla sağlanır: süreç nasıl kapanırsa kapansın
// (bilgisayarın kapanması dahil) kanal işletim sistemi tarafından bırakılır, eski kilit kalmaz.
export function pipeName(cfg) {
  const tag = createHash('sha1').update(path.resolve(cfg.dbPath).toLowerCase()).digest('hex').slice(0, 12);
  return `\\\\.\\pipe\\codex-claude-santral-${tag}`;
}

/** Çalışan kopyaya bağlanır. `command` 'info' ya da 'stop'. Çalışan yoksa null döner. */
export function askRunning(pipe, command = 'info', timeoutMs = 1500) {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; socket.destroy(); resolve(value); } };
    const socket = net.connect(pipe);
    socket.setTimeout(timeoutMs, () => finish(null));
    socket.once('connect', () => socket.write(`${command}\n`));
    socket.on('data', (chunk) => { data += chunk; });
    socket.once('end', () => { try { finish(JSON.parse(data)); } catch { finish(null); } });
    socket.once('error', () => finish(null));
  });
}

function localStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Günlüğe yazılan özet: kesilmez (en çok 6000 karakter), her satırı alıntı olarak girintilenir. */
export function journalBlock(text) {
  const clean = String(text ?? '').trim();
  if (!clean) return '  > (özet yok)';
  const shown = clean.length > 6000 ? `${clean.slice(0, 6000)}\n[özet 6000 karakterde kesildi; tamamı state\\santral-runs altındaki çalışma kaydında]` : clean;
  return shown.split(/\r?\n/u).map((line) => `  > ${line}`).join('\n');
}

function loadCounters(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return {
      ...Object.fromEntries(SIDES.map((side) => [side, Array.isArray(parsed[side]) ? parsed[side] : []])),
      attempts: parsed.attempts && typeof parsed.attempts === 'object' && !Array.isArray(parsed.attempts) ? parsed.attempts : {},
    };
  } catch { return { ...Object.fromEntries(SIDES.map((side) => [side, []])), attempts: {} }; }
}

async function main(argv) {
  const configArg = argv.indexOf('--config');
  const cfg = loadConfig(configArg >= 0 ? path.resolve(argv[configArg + 1]) : undefined);
  const stateDir = path.dirname(cfg.dbPath);
  const logFile = path.join(stateDir, 'santral.log');
  const counterFile = path.join(stateDir, 'santral-sayac.json');
  const journalFile = cfg.journalFile ?? path.join(HERE, 'GUNLUK.md');
  const pausedFile = `${cfg.dbPath}.paused`;
  const pipe = pipeName(cfg);

  if (argv.includes('--pause')) {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(pausedFile, `${localStamp()}\n`, 'utf8');
    console.log('Santral duraklatıldı: mesajlar kutuda birikir, kimse uyandırılmaz. Açmak için: node santral.mjs --resume');
    return;
  }
  if (argv.includes('--resume')) {
    rmSync(pausedFile, { force: true });
    console.log('Duraklatma kaldırıldı.');
    return;
  }
  if (argv.includes('--stop')) {
    const stopped = await askRunning(pipe, 'stop', 20_000);
    if (!stopped) { console.log('Santral çalışmıyor.'); return; }
    console.log(`Santral durduruldu (pid ${stopped.pid}).${stopped.killed ? ` Süren ${stopped.killed} uyandırma kesildi; okunmamış mesajlar bir sonraki başlatmada yeniden denenir.` : ''}`);
    return;
  }
  const lock = await askRunning(pipe, 'info');
  const running = Boolean(lock);
  if (argv.includes('--status')) {
    console.log(running ? `Santral çalışıyor (pid ${lock.pid}, başlangıç ${lock.started}).` : 'Santral çalışmıyor.');
    console.log(existsSync(pausedFile) ? 'Duraklatılmış: evet' : 'Duraklatılmış: hayır');
    const counters = loadCounters(counterFile);
    for (const side of SIDES) {
      const box = new Mailbox({ dbPath: cfg.dbPath, project: cfg.project, session: cfg.session, actor: side });
      const used = createRateLimiter({ maxPerHour: cfg.maxWakesPerHour, stamps: counters[side] }).count();
      console.log(`${side}: uyandırma bekleyen ${box.pending({ limit: 100 }).length}, okunmamış ${box.status().unread}, son bir saatte uyandırma ${used}/${cfg.maxWakesPerHour}`);
      box.close();
    }
    return;
  }
  if (running) { console.log(`Santral zaten çalışıyor (pid ${lock.pid}).`); return; }

  mkdirSync(stateDir, { recursive: true });
  rmSync(path.join(stateDir, 'santral.lock'), { force: true }); // ilk sürümden kalan kilit dosyası
  const me = { pid: process.pid, started: localStamp() };
  let shutdown = async () => 0;
  const control = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', async (chunk) => {
      if (String(chunk).trim() !== 'stop') { socket.end(JSON.stringify(me)); return; }
      const killed = await shutdown();
      socket.end(JSON.stringify({ ...me, killed }), () => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    });
  });
  try {
    await new Promise((resolve, reject) => { control.once('error', reject); control.listen(pipe, resolve); });
  } catch (error) {
    console.log(error.code === 'EADDRINUSE' ? 'Santral zaten çalışıyor.' : `Santral başlatılamadı: ${error.message}`);
    return;
  }
  const log = (text) => { try { appendFileSync(logFile, `${localStamp()} ${text}\n`, 'utf8'); } catch { /* günlük yazılamazsa çalışmayı sürdür */ } };
  const journal = (text) => { try { appendFileSync(journalFile, text, 'utf8'); } catch { /* aynı */ } };
  const rules = readFileSync(path.join(HERE, 'kurallar.md'), 'utf8');
  const runner = createRunner(cfg, { runsDir: path.join(stateDir, 'santral-runs') });
  const owner = `santral-${randomUUID()}`;
  const leaseMs = (cfg.runTimeoutMinutes + 2) * 60_000;
  const counters = loadCounters(counterFile);
  const saveCounters = () => { try { writeFileSync(counterFile, JSON.stringify(counters), 'utf8'); } catch { /* sayaç yazılamazsa çalışmayı sürdür */ } };
  // Deneme sayıları da diske yazılır: yeniden başlatma "en çok 3 deneme" sınırını sıfırlamasın.
  const attempts = new Map(Object.entries(counters.attempts ?? {}).filter(([, n]) => Number.isInteger(n)));
  const persistAttempts = () => { counters.attempts = Object.fromEntries(attempts); saveCounters(); };
  for (const method of ['set', 'delete']) {
    const original = attempts[method].bind(attempts);
    attempts[method] = (...methodArgs) => { const result = original(...methodArgs); persistAttempts(); return result; };
  }
  const state = Object.fromEntries(SIDES.map((side) => [side, {
    mailbox: new Mailbox({ dbPath: cfg.dbPath, project: cfg.project, session: cfg.session, actor: side }),
    limiter: createRateLimiter({
      maxPerHour: cfg.maxWakesPerHour, stamps: counters[side],
      onChange: (stamps) => { counters[side] = stamps; saveCounters(); },
    }),
    busy: false, nextTry: 0, failures: 0, lastNote: '',
  }]));
  let stopping = false;
  log(`başladı pid=${process.pid} saatlik sınır=${cfg.maxWakesPerHour} süre sınırı=${cfg.runTimeoutMinutes}dk`);

  const note = (side, text) => { if (state[side].lastNote !== text) { state[side].lastNote = text; log(`${side}: ${text}`); } };
  const who = { claude: 'Claude', codex: 'Codex' };

  const tick = () => {
    if (stopping) return;
    for (const side of SIDES) {
      const s = state[side];
      if (s.busy || Date.now() < s.nextTry) continue;
      s.busy = true;
      dispatchOnce({
        side, mailbox: s.mailbox, runner, limiter: s.limiter, owner, leaseMs, rules, attempts,
        maxAttempts: cfg.maxAttemptsPerMessage, paused: () => existsSync(pausedFile),
      })
        .then((r) => {
          if (r.outcome === 'idle') { s.lastNote = ''; return; }
          if (r.outcome === 'paused') { note(side, 'duraklatılmış, uyandırma yapılmıyor'); return; }
          if (r.outcome === 'busy-elsewhere') { note(side, 'mesaj başka bir teslimatçıda'); return; }
          if (r.infoIds?.length) log(`${side}: BİLGİ mesajı, uyandırılmadı (${r.infoIds.join(', ')})`);
          if (r.abandonedIds?.length) {
            log(`${side}: VAZGEÇİLDİ, ${cfg.maxAttemptsPerMessage} deneme başarısız (${r.abandonedIds.join(', ')})`);
            journal(`- ${localStamp()} | DİKKAT: ${who[side]} için ${cfg.maxAttemptsPerMessage} uyandırma denemesi başarısız oldu, vazgeçildi | mesaj ${r.abandonedIds.join(', ')} | mesaj kutuda okunmamış duruyor, elle bakılmalı\n`);
          }
          if (r.outcome === 'info-only' || r.outcome === 'abandoned') return;
          if (r.outcome === 'rate-limited') {
            s.nextTry = r.retryAt;
            note(side, `saatlik uyandırma sınırı doldu (${cfg.maxWakesPerHour}); ${localStamp(new Date(r.retryAt))} sonrasına ertelendi`);
            journal(`- ${localStamp()} | ${who[side]} uyandırılmadı: saatlik sınır (${cfg.maxWakesPerHour}) doldu, ${localStamp(new Date(r.retryAt))} sonrasında denenecek | mesaj ${r.ids.join(', ')}\n`);
            return;
          }
          const seconds = Math.round((r.run?.durationMs ?? 0) / 1000);
          if (r.outcome === 'delivered') {
            s.failures = 0; s.lastNote = ''; s.authNoted = false;
            log(`${side}: uyandırıldı, başarılı, ${seconds}sn (${r.ids.join(', ')})`);
            journal(`- ${localStamp()} | ${who[side]} uyandırıldı (${LABELS[side]}) | ${seconds} sn | mesaj ${r.ids.join(', ')}\n${journalBlock(r.run?.finalText)}\n`);
            return;
          }
          // failed
          const why = stopping ? 'Santral durduruldu' : r.run?.timedOut ? 'süre sınırı' : (r.run?.error ?? `exit ${r.run?.exitCode}`);
          if (r.lost.length) {
            log(`${side}: uyandırma yarıda kesildi (${why}); mesaj okunmuş, yeniden UYANDIRILMAYACAK (${r.lost.join(', ')})`);
            journal(`- ${localStamp()} | DİKKAT: ${who[side]} oturumu yarıda kesildi (${why}) | mesaj okundu işaretlenmiş, yeniden uyandırılmayacak; iş yarım kalmış olabilir, elle bakılmalı | mesaj ${r.lost.join(', ')}\n${journalBlock(r.run?.finalText)}\n`);
          }
          if (r.retryIds.length) {
            if (stopping) { log(`${side}: uyandırma kesildi (${why}); mesaj okunmamış, bir sonraki başlatmada denenecek (${r.retryIds.join(', ')})`); return; }
            if (r.auth) {
              // Komut satırının girişi kapalı: mesaj kutuda bekler, deneme hakkı harcanmaz, seyrek aralıkla yeniden denenir.
              const fix = side === 'claude' ? 'ilk denenecek: terminalde `claude auth login` (README.tr.md, Sorun giderme)' : 'ilk denenecek: terminalde `codex login` (README.tr.md, Sorun giderme)';
              s.nextTry = Date.now() + AUTH_RETRY_MINUTES * 60_000;
              log(`${side}: uyandırma BAŞARISIZ, komut satırı girişi kapalı; ${fix}; ${AUTH_RETRY_MINUTES}dk sonra yeniden (${r.retryIds.join(', ')})`);
              if (!s.authNoted) {
                s.authNoted = true;
                journal(`- ${localStamp()} | DİKKAT: ${who[side]} uyandırılamadı, komut satırı girişinin süresi dolmuş | ${fix}. Mesaj kutuda bekliyor ve silinmedi; giriş yapılınca ${AUTH_RETRY_MINUTES} dk içinde kendiliğinden denenir, hemen denemek için Santral yeniden başlatılır | mesaj ${r.retryIds.join(', ')}\n`);
              }
              return;
            }
            s.failures += 1;
            const waitMin = Math.min(30, 2 ** (s.failures - 1));
            s.nextTry = Date.now() + waitMin * 60_000;
            log(`${side}: uyandırma BAŞARISIZ (${why}), ${waitMin}dk sonra yeniden (${r.retryIds.join(', ')})`);
            journal(`- ${localStamp()} | ${who[side]} uyandırılamadı (${why}) | ${waitMin} dk sonra yeniden denenecek, en çok ${cfg.maxAttemptsPerMessage} deneme | mesaj ${r.retryIds.join(', ')}\n`);
          }
        })
        .catch((error) => { s.nextTry = Date.now() + 30_000; note(side, `hata: ${error?.code ?? error?.message}`); })
        .finally(() => { s.busy = false; });
    }
  };

  const timer = setInterval(tick, cfg.pollMs);
  let shutdownPromise = null;
  // İkinci bir durdurma isteği ya da sinyal aynı kapanışı bekler; kira bırakılmadan çıkılmaz.
  shutdown = () => {
    shutdownPromise ??= (async () => {
      stopping = true;
      clearInterval(timer);
      const killed = killActiveChildren();
      const deadline = Date.now() + 30_000;
      while (SIDES.some((side) => state[side].busy) && Date.now() < deadline) await sleep(100);
      const stuck = SIDES.filter((side) => state[side].busy);
      log(`durdu${killed ? ` (${killed} uyandırma kesildi)` : ''}${stuck.length ? ` DİKKAT: ${stuck.join(', ')} oturumu 30 sn içinde kapanmadı, mesajı ${cfg.runTimeoutMinutes + 2} dk'ya kadar bekleyebilir` : ''}`);
      control.close();
      return killed;
    })();
    return shutdownPromise;
  };
  const onSignal = () => { shutdown().then(() => process.exit(0)); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  tick();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => { console.error(`Santral hata: ${error.message}`); process.exit(1); });
}
