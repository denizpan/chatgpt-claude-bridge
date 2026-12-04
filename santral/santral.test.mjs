// Santral'in karar mantığını sahte çalıştırıcı ve geçici veritabanıyla dener. Gerçek Claude ya da Codex çağrılmaz.
//   node --no-warnings --test santral/santral.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Mailbox } from '../lib/mailbox.mjs';
import {
  LABELS, askRunning, buildWakePrompt, cleanEnv, createRateLimiter, dispatchOnce, isInfoOnly, journalBlock, killActiveChildren,
  codexConfigMcpNames, featureDisableArgs, loadConfig, mcpDisableArgs, pipeName, runChild,
  BRIDGE_SERVER, isAuthFailure,
} from './santral.mjs';
import { chooseValues, localFiles } from '../setup.mjs';

const HERE_TEST = path.dirname(fileURLToPath(import.meta.url));

/**
 * Depoda gerçek config.json yoktur (kullanıcıya özeldir, git dışında tutulur). Sınamalar, kurulum betiğinin
 * örnek şablonlardan ürettiği iki dosyayı geçici bir klasörde kullanır: Santral ayarı ve uyanan Claude'un bağlantı dosyası.
 */
function generated(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'santral-ornek-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const values = chooseValues({
    root: path.resolve(HERE_TEST, '..'), pair: 'test-pair', dbPath: path.join(dir, 'state', 'messages.sqlite'), workDir: dir, local: null,
  });
  const [config, wired] = localFiles(values).map(({ text }) => text);
  const cfgFile = path.join(dir, 'config.json');
  writeFileSync(cfgFile, config, 'utf8');
  return { values, cfg: loadConfig(cfgFile), wired: JSON.parse(wired).mcpServers };
}

function setup(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'santral-test-'));
  const base = { dbPath: path.join(dir, 'm.sqlite'), project: 'p', session: 's' };
  const claude = new Mailbox({ ...base, actor: 'claude' });
  const codex = new Mailbox({ ...base, actor: 'codex' });
  t.after(() => { claude.close(); codex.close(); rmSync(dir, { recursive: true, force: true }); });
  return { claude, codex };
}
const okRunner = (calls) => async (job) => { calls.push(job); return { ok: true, durationMs: 5, finalText: 'tamam' }; };
const args = (extra) => ({ owner: 'santral-test', leaseMs: 60_000, rules: 'KURAL-METNI', limiter: createRateLimiter({ maxPerHour: 10 }), ...extra });

test('yeni mesaj alıcıyı bir kez uyandırır ve teslim edildi işaretlenir', async (t) => {
  const { claude, codex } = setup(t);
  const sent = claude.send({ body: 'Konu: deneme\nGIZLI-GOVDE', requestId: 'r1' });
  const calls = [];
  const first = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner(calls) }));
  assert.equal(first.outcome, 'delivered');
  assert.deepEqual(first.ids, [sent.id]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].side, 'codex');
  assert.ok(codex.inbox({ unreadOnly: false })[0].deliveredAt);
  const second = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner(calls) }));
  assert.equal(second.outcome, 'idle');
  assert.equal(calls.length, 1, 'aynı mesaj ikinci kez uyandırmamalı');
});

test('gönderen taraf kendi mesajı için uyandırılmaz', async (t) => {
  const { claude } = setup(t);
  claude.send({ body: 'Konu: deneme', requestId: 'r1' });
  const calls = [];
  const r = await dispatchOnce(args({ side: 'claude', mailbox: claude, runner: okRunner(calls) }));
  assert.equal(r.outcome, 'idle');
  assert.equal(calls.length, 0);
});

test('uyandırma metni etiketle başlar, kimliği ve kuralları taşır, mesaj gövdesini taşımaz', async (t) => {
  const { claude, codex } = setup(t);
  const sent = codex.send({ body: 'Konu: görsel hazır\nGIZLI-GOVDE', requestId: 'r1' });
  const calls = [];
  await dispatchOnce(args({ side: 'claude', mailbox: claude, runner: okRunner(calls) }));
  const prompt = calls[0].prompt;
  assert.equal(prompt.split('\n')[0], 'Incoming from Codex');
  assert.ok(prompt.includes(sent.id));
  assert.ok(prompt.includes('KURAL-METNI'));
  assert.ok(!prompt.includes('GIZLI-GOVDE'));
  assert.equal(buildWakePrompt({ side: 'codex', messages: [sent], rules: 'x' }).split('\n')[0], LABELS.codex);
  assert.equal(LABELS.codex, 'Incoming from Claude');
});

test('BİLGİ mesajı uyandırmaz ama teslim edildi işaretlenir', async (t) => {
  const { claude, codex } = setup(t);
  claude.send({ body: 'BİLGİ\nKonu: iş kapandı', requestId: 'r1' });
  const calls = [];
  const r = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner(calls) }));
  assert.equal(r.outcome, 'info-only');
  assert.equal(calls.length, 0);
  assert.equal(codex.pending().length, 0);
  assert.equal(codex.inbox().length, 1, 'okunmamış olarak kutuda kalır');
  assert.equal(isInfoOnly('BILGI: not'), true);
  assert.equal(isInfoOnly('Konu: BİLGİ istiyorum'), false);
  assert.equal(isInfoOnly('Bilgilendirme'), false);
});

test('BİLGİ ve iş mesajı birlikte gelirse yalnız iş mesajı için uyandırılır', async (t) => {
  const { claude, codex } = setup(t);
  claude.send({ body: 'BİLGİ: not', requestId: 'r1' });
  const work = claude.send({ body: 'Konu: iş', requestId: 'r2' });
  const calls = [];
  const r = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner(calls) }));
  assert.equal(r.outcome, 'delivered');
  assert.deepEqual(r.ids, [work.id]);
  assert.equal(codex.pending().length, 0);
});

test('başarısız uyandırmada mesaj beklemede kalır ve yeniden denenebilir', async (t) => {
  const { claude, codex } = setup(t);
  claude.send({ body: 'Konu: deneme', requestId: 'r1' });
  const failed = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: async () => ({ ok: false, exitCode: 1 }) }));
  assert.equal(failed.outcome, 'failed');
  assert.equal(codex.pending().length, 1);
  const thrown = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: async () => { throw new Error('spawn'); } }));
  assert.equal(thrown.outcome, 'failed');
  const calls = [];
  const retry = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner(calls) }));
  assert.equal(retry.outcome, 'delivered');
});

test('giriş süresi dolmuşsa deneme hakkı harcanmaz, mesajdan vazgeçilmez', async (t) => {
  const { claude, codex } = setup(t);
  const sent = codex.send({ body: 'Konu: deneme', requestId: 'r1' });
  const attempts = new Map();
  // 2026-12-04'te gerçek `claude -p` çıktısı: exit 1 ve bu metin.
  const expired = async () => ({ ok: false, exitCode: 1, finalText: 'Login expired · Run /login to sign in again, or re-authenticate your Anthropic profile' });
  for (let i = 0; i < 5; i += 1) {
    const r = await dispatchOnce(args({ side: 'claude', mailbox: claude, runner: expired, attempts, maxAttempts: 3 }));
    assert.equal(r.outcome, 'failed');
    assert.equal(r.auth, true);
    assert.deepEqual(r.retryIds, [sent.id]);
  }
  assert.equal(attempts.get(sent.id) ?? 0, 0, 'giriş hatası deneme sayısını artırmamalı');
  assert.equal(claude.pending().length, 1, 'mesaj beklemede kalmalı');
  // Sıradan bir hata ise eskisi gibi sayılır ve üçüncüden sonra vazgeçilir.
  const plain = async () => ({ ok: false, exitCode: 1, finalText: 'başka bir hata' });
  for (let i = 0; i < 3; i += 1) assert.equal((await dispatchOnce(args({ side: 'claude', mailbox: claude, runner: plain, attempts, maxAttempts: 3 }))).auth, false);
  assert.equal(attempts.get(sent.id), 3);
  assert.equal((await dispatchOnce(args({ side: 'claude', mailbox: claude, runner: plain, attempts, maxAttempts: 3 }))).outcome, 'abandoned');
  assert.equal(isAuthFailure({ finalText: 'tamam' }), false);
  assert.equal(isAuthFailure({ error: 'spawn ENOENT' }), false);
  assert.equal(isAuthFailure({ finalText: 'Not logged in · Please run /login' }), true);
  assert.equal(isAuthFailure({ finalText: 'Login expired', durationMs: 3000 }), true);
  // Uzun süren ya da süre sınırına takılan oturumun çıktısında aynı sözcükler geçse de giriş hatası sayılmaz.
  assert.equal(isAuthFailure({ finalText: 'Login expired · Run /login', timedOut: true, durationMs: 3000 }), false);
  assert.equal(isAuthFailure({ finalText: 'Mesajda "Login expired" sorunu anlatılıyor', durationMs: 20 * 60_000 }), false);
  const slow = async () => ({ ok: false, timedOut: true, durationMs: 30 * 60_000, finalText: 'Run /login to sign in again' });
  const before = attempts.get(sent.id);
  const other = codex.send({ body: 'Konu: ikinci', requestId: 'r2' });
  const slowRun = await dispatchOnce(args({ side: 'claude', mailbox: claude, runner: slow, attempts, maxAttempts: 3 }));
  assert.equal(slowRun.auth, false);
  assert.equal(attempts.get(other.id), 1, 'süre sınırına takılan deneme sayılmalı');
  assert.equal(attempts.get(sent.id), before);
});

test('uyandırma metni ve izinli araç adları köprünün ortak sunucu adını kullanır', () => {
  const prompt = buildWakePrompt({ side: 'claude', messages: [{ id: 'm1' }], rules: 'x' });
  assert.ok(prompt.includes(`(${BRIDGE_SERVER})`));
  assert.ok(!/[a-z0-9]-agent-bridge/iu.test(prompt), 'uyandırma metninde projeye özel sunucu adı kalmamalı');
});

test('saatlik sınır dolunca uyandırılmaz, mesaj beklemede kalır', async (t) => {
  const { claude, codex } = setup(t);
  let now = 1_000_000;
  const limiter = createRateLimiter({ maxPerHour: 2, now: () => now });
  const calls = [];
  for (const id of ['r1', 'r2']) {
    claude.send({ body: `Konu: ${id}`, requestId: id });
    assert.equal((await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner(calls), limiter }))).outcome, 'delivered');
  }
  claude.send({ body: 'Konu: r3', requestId: 'r3' });
  const limited = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner(calls), limiter }));
  assert.equal(limited.outcome, 'rate-limited');
  assert.equal(limited.retryAt, 1_000_000 + 3_600_000);
  assert.equal(calls.length, 2);
  assert.equal(codex.pending().length, 1);
  now += 3_600_001;
  assert.equal((await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner(calls), limiter }))).outcome, 'delivered');
});

test('başarısız denemeler de saatlik sınırdan düşer', async (t) => {
  const { claude, codex } = setup(t);
  const limiter = createRateLimiter({ maxPerHour: 2 });
  claude.send({ body: 'Konu: deneme', requestId: 'r1' });
  const bad = async () => ({ ok: false, exitCode: 1 });
  await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: bad, limiter }));
  await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: bad, limiter }));
  assert.equal((await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: bad, limiter }))).outcome, 'rate-limited');
});

test('duraklatılmışken hiçbir şey yapılmaz', async (t) => {
  const { claude, codex } = setup(t);
  claude.send({ body: 'Konu: deneme', requestId: 'r1' });
  const calls = [];
  const r = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner(calls), paused: () => true }));
  assert.equal(r.outcome, 'paused');
  assert.equal(calls.length, 0);
  assert.equal(codex.pending().length, 1);
});

test('başka bir teslimatçının kirasındaki mesaja dokunulmaz', async (t) => {
  const { claude, codex } = setup(t);
  const sent = claude.send({ body: 'Konu: deneme', requestId: 'r1' });
  assert.equal(codex.claimDelivery({ id: sent.id, owner: 'baskasi', ttlMs: 60_000 }), true);
  const calls = [];
  const r = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner(calls) }));
  assert.equal(r.outcome, 'busy-elsewhere');
  assert.equal(calls.length, 0);
});

test('elle okunmuş mesaj için uyandırılmaz', async (t) => {
  const { claude, codex } = setup(t);
  const sent = claude.send({ body: 'Konu: deneme', requestId: 'r1' });
  codex.read({ id: sent.id });
  const calls = [];
  assert.equal((await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner(calls) }))).outcome, 'idle');
});

test('alt süreç ortamından CLAUDE ve ANTHROPIC değişkenleri ayıklanır', () => {
  const env = cleanEnv({ PATH: 'x', CLAUDE_CODE_SESSION_ID: '1', CLAUDECODE: '1', ANTHROPIC_BASE_URL: 'u', APPDATA: 'a' });
  assert.deepEqual(env, { PATH: 'x', APPDATA: 'a' });
});

test('tek kopya: canlı bir PID taşıyan eski kilit dosyası başlatmayı engellemez; ikinci kopya kapanır; --stop durdurur', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'santral-proc-'));
  const cfgFile = path.join(dir, 'config.json');
  const cfg = { dbPath: path.join(dir, 'state', 'm.sqlite'), project: 'p', session: 's', workDir: dir, journalFile: path.join(dir, 'G.md'), pollMs: 200 };
  writeFileSync(cfgFile, JSON.stringify(cfg), 'utf8');
  mkdirSync(path.join(dir, 'state'));
  // Bilgisayar kapanınca geride kalan kilit: içindeki PID yeniden kullanılmış ve canlı (burada test sürecinin kendi PID'i).
  const staleLock = path.join(dir, 'state', 'santral.lock');
  writeFileSync(staleLock, JSON.stringify({ pid: process.pid, started: 'eski' }), 'utf8');
  const script = fileURLToPath(new URL('./santral.mjs', import.meta.url));
  const run = (...extra) => spawnSync(process.execPath, ['--no-warnings', script, '--config', cfgFile, ...extra], { encoding: 'utf8' });

  const daemon = spawn(process.execPath, ['--no-warnings', script, '--config', cfgFile], { stdio: 'ignore' });
  const exited = new Promise((resolve) => daemon.once('exit', resolve));
  t.after(() => { daemon.kill(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

  let info = null;
  for (let i = 0; i < 50 && !info; i += 1) {
    info = await askRunning(pipeName(cfg));
    if (!info) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(info, 'eski kilit dosyasına rağmen başlamalı');
  assert.equal(info.pid, daemon.pid);
  assert.equal(existsSync(staleLock), false, 'eski kilit dosyası temizlenmeli');

  assert.match(run().stdout, /zaten çalışıyor/u);
  assert.match(run('--status').stdout, /Santral çalışıyor/u);
  assert.match(run('--stop').stdout, /durduruldu/u);
  await exited;
  assert.equal(await askRunning(pipeName(cfg)), null);
  assert.match(run('--status').stdout, /Santral çalışmıyor/u);
});

test('oturum mesajı okuyup yarıda kesilirse: kayıp olarak bildirilir, yeniden denenecek denmez', async (t) => {
  const { claude, codex } = setup(t);
  const sent = claude.send({ body: 'Konu: deneme', requestId: 'r1' });
  const readThenDie = async () => { codex.read({ id: sent.id }); return { ok: false, timedOut: true }; };
  const r = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: readThenDie }));
  assert.equal(r.outcome, 'failed');
  assert.deepEqual(r.lost, [sent.id]);
  assert.deepEqual(r.retryIds, []);
  assert.equal(codex.pending().length, 0);
});

test('oturum mesajı okumadan kesilirse: yeniden denenir', async (t) => {
  const { claude, codex } = setup(t);
  const sent = claude.send({ body: 'Konu: deneme', requestId: 'r1' });
  const r = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: async () => ({ ok: false, exitCode: 1 }) }));
  assert.deepEqual(r.retryIds, [sent.id]);
  assert.deepEqual(r.lost, []);
  assert.equal(codex.pending().length, 1);
});

test('aynı mesaj en çok üç kez denenir, sonra vazgeçilir ve okunmamış olarak kutuda kalır', async (t) => {
  const { claude, codex } = setup(t);
  const sent = claude.send({ body: 'Konu: deneme', requestId: 'r1' });
  const attempts = new Map();
  let calls = 0;
  const bad = async () => { calls += 1; return { ok: false, exitCode: 1 }; };
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: bad, attempts, maxAttempts: 3 }))).outcome, 'failed');
  }
  const fourth = await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: bad, attempts, maxAttempts: 3 }));
  assert.equal(fourth.outcome, 'abandoned');
  assert.deepEqual(fourth.abandonedIds, [sent.id]);
  assert.equal(calls, 3);
  assert.equal(codex.pending().length, 0, 'artık uyandırma beklemez');
  assert.equal(codex.inbox().length, 1, 'okunmamış olarak kutuda kalır');
});

test('başarılı uyandırma deneme sayacını temizler', async (t) => {
  const { claude, codex } = setup(t);
  const sent = claude.send({ body: 'Konu: deneme', requestId: 'r1' });
  const attempts = new Map();
  await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: async () => ({ ok: false, exitCode: 1 }), attempts }));
  assert.equal(attempts.get(sent.id), 1);
  await dispatchOnce(args({ side: 'codex', mailbox: codex, runner: okRunner([]), attempts }));
  assert.equal(attempts.has(sent.id), false);
});

test('saatlik sayaç kaydedilir ve yeniden başlatmada sıfırlanmaz', () => {
  let now = 5_000_000;
  let saved = [];
  const first = createRateLimiter({ maxPerHour: 2, now: () => now, onChange: (stamps) => { saved = stamps; } });
  first.record(); now += 1000; first.record();
  assert.equal(saved.length, 2);
  const afterRestart = createRateLimiter({ maxPerHour: 2, now: () => now, stamps: saved });
  assert.equal(afterRestart.allow(), false);
  assert.equal(afterRestart.count(), 2);
  now += 3_600_000;
  assert.equal(afterRestart.allow(), true);
});

test('uyandırma metni okundu işaretini en sona bırakır', () => {
  const prompt = buildWakePrompt({ side: 'claude', messages: [{ id: 'x' }], rules: 'KURAL' });
  assert.ok(prompt.indexOf('bridge_reply') < prompt.indexOf('EN SON'));
  assert.ok(prompt.indexOf('EN SON') < prompt.indexOf('KURALLAR'));
  assert.match(prompt, /Henüz okundu işaretleme/u);
});

test('günlük özeti kesilmez: 700 karakterden uzun metnin sonu da yazılır', () => {
  const text = `${'a'.repeat(1500)}\nSON-SATIR: karar gerekiyor mu?`;
  const block = journalBlock(text);
  assert.ok(block.includes('SON-SATIR: karar gerekiyor mu?'));
  assert.ok(block.split('\n').every((line) => line.startsWith('  > ')));
  assert.equal(journalBlock(''), '  > (özet yok)');
  assert.match(journalBlock('b'.repeat(7000)), /özet 6000 karakterde kesildi/u);
});

test('BİLGİ ilk sözcükse uyandırmaz', () => {
  for (const body of ['BİLGİ not', 'BİLGİ: not', 'BİLGİ - not', 'BILGI\nKonu: x', '  BİLGİ\n']) assert.equal(isInfoOnly(body), true, body);
  for (const body of ['Bilgilendirme', 'Konu: BİLGİ', 'İZİN GEREKİYOR\nBİLGİ', 'Bilgi ver: kaç görsel var?', 'bilgi: not']) assert.equal(isInfoOnly(body), false, body);
});

test('durdurma süren alt süreci keser', async () => {
  const started = Date.now();
  const running = runChild(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: os.tmpdir(), input: '', timeoutMs: 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(killActiveChildren(), 1);
  const result = await running;
  assert.notEqual(result.exitCode, 0);
  assert.ok(Date.now() - started < 15_000);
  assert.equal(killActiveChildren(), 0);
});

test('Codex oturumunda izin listesi dışındaki MCP bağlantıları kapatılır', (t) => {
  const args = mcpDisableArgs(['agent-bridge', 'node_repl', 'example-paid-service', 'example-live-site'], ['agent-bridge', 'node_repl']);
  assert.deepEqual(args, ['-c', 'mcp_servers.example-paid-service.enabled=false', '-c', 'mcp_servers.example-live-site.enabled=false']);
  assert.throws(() => mcpDisableArgs(['kötü ad'], []), /Beklenmeyen/u);
  assert.equal(BRIDGE_SERVER, 'agent-bridge');
  // Örnek ayarda yalnız köprü açık kalır; başka bağlantı eklemek kullanıcının kararıdır.
  assert.deepEqual(generated(t).cfg.codex.allowMcpServers, [BRIDGE_SERVER]);
  const toml = [
    '[plugins."x@y"]', 'enabled = true', '',
    '[mcp_servers.node_repl]', 'command = "a"', '',
    '[mcp_servers.agent-bridge.env]', 'A = "b"',
    '[mcp_servers.example-live-site]', 'url = "u"', '',
  ].join('\r\n');
  assert.deepEqual(codexConfigMcpNames(toml), ['node_repl', 'example-live-site']);
});

test('Codex oturumunda uygulama bağlantıları, bilgisayar ve tarayıcı kullanımı kapatılır; görsel üretimi kapatılmaz', (t) => {
  const features = generated(t).cfg.codex.disableFeatures;
  for (const name of ['apps', 'computer_use', 'browser_use']) assert.ok(features.includes(name), name);
  assert.ok(!features.includes('image_generation'));
  assert.deepEqual(featureDisableArgs(['apps', 'computer_use']), ['--disable', 'apps', '--disable', 'computer_use']);
  assert.throws(() => featureDisableArgs(['kötü ad']), /Beklenmeyen/u);
});

test('şablondan üretilen config.json yüklenir ve köprüyle aynı posta kutusunu gösterir', (t) => {
  const { values, cfg, wired } = generated(t);
  assert.equal(cfg.project, 'default');
  // Uyanan Claude oturumunun bağlantı dosyası Santral'in izlediği kutuyla ve sunucu adıyla bire bir aynı olmalı.
  assert.deepEqual(Object.keys(wired), [BRIDGE_SERVER]);
  assert.equal(wired[BRIDGE_SERVER].env.BRIDGE_PROJECT, cfg.project);
  assert.equal(wired[BRIDGE_SERVER].env.BRIDGE_SESSION, cfg.session);
  assert.equal(path.resolve(wired[BRIDGE_SERVER].env.BRIDGE_DB), path.resolve(cfg.dbPath));
  assert.equal(wired[BRIDGE_SERVER].env.BRIDGE_ACTOR, 'claude');
  assert.equal(path.resolve(wired[BRIDGE_SERVER].args[0]), path.resolve(HERE_TEST, '..', 'server.mjs'));
  assert.equal(cfg.session, 'test-pair');
  assert.equal(cfg.session, values.pair);
  assert.ok(cfg.dbPath.endsWith('state/messages.sqlite'));
  // Örnek ayar dar başlar: Claude tarafında yalnız okuma araçları, Codex tarafında salt okunur kum havuzu.
  assert.equal(cfg.claude.tools, 'Read,Glob,Grep');
  assert.ok(!cfg.claude.tools.split(',').some((tool) => /^(Bash|PowerShell)$/u.test(tool)), 'Claude tarafında kabuk aracı açık olmamalı');
  assert.equal(cfg.codex.sandbox, 'read-only');
  assert.equal(cfg.maxWakesPerHour, 6);
  assert.equal(cfg.maxAttemptsPerMessage, 3);
});

test('ayar dosyasında yazmayan alanlar dar varsayılanlarla dolar', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'santral-varsayilan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgFile = path.join(dir, 'config.json');
  writeFileSync(cfgFile, JSON.stringify({ dbPath: path.join(dir, 'm.sqlite'), project: 'p', session: 's', workDir: dir }), 'utf8');
  const cfg = loadConfig(cfgFile);
  assert.equal(cfg.claude.tools, 'Read,Glob,Grep');
  assert.equal(cfg.codex.sandbox, 'read-only');
  assert.deepEqual(cfg.codex.allowMcpServers, [BRIDGE_SERVER]);
  assert.ok(cfg.codex.disableFeatures.includes('apps'));
  // Sınırlar da örnek ayarla aynı: anahtar silinse bile saatlik 6, 20 dakika, uyandırma başına 2 USD.
  assert.equal(cfg.maxWakesPerHour, 6);
  assert.equal(cfg.runTimeoutMinutes, 20);
  assert.equal(cfg.maxAttemptsPerMessage, 3);
  assert.equal(cfg.claude.maxBudgetUsdPerWake, 2);
});
