import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
const connections = new WeakMap();
function fixture(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  connections.set(t, []);
  t.after(async () => {
    for (const client of connections.get(t).reverse()) await client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return join(dir, 'messages.sqlite');
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  const end = Date.now() + 6000;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await delay(30);
  }
  throw new Error('Condition not reached within 6 seconds');
}
const unpack = result => {
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
};

async function connect(t, dbPath, actor, extra = {}) {
  const client = new Client({ name: `synthetic-${actor}`, version: '1.0.0' });
  connections.get(t).push(client);
  const events = [];
  client.fallbackNotificationHandler = notification => events.push(notification);
  const transport = new StdioClientTransport({
    command: process.execPath, args: [serverPath], stderr: 'pipe',
    env: { ...process.env, BRIDGE_DB: dbPath, BRIDGE_ACTOR: actor, BRIDGE_PROJECT: 'synthetic-project', BRIDGE_SESSION: 'synthetic-pair', BRIDGE_DELIVERY: 'manual', ...extra },
  });
  let stderr = '';
  const connecting = client.connect(transport);
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  await connecting;
  return { client, events, stderr: () => stderr, call: async (name, args = {}) => unpack(await client.callTool({ name, arguments: args })) };
}

test('two real stdio MCP processes exchange a durable request and reply without any AI sessions', async t => {
  const db = fixture(t, 'bridge-mcp-');
  const codex = await connect(t, db, 'codex');
  const claude = await connect(t, db, 'claude');
  const listed = await codex.client.listTools();
  assert.equal(listed.tools.length, 6);
  const first = await codex.call('bridge_send', { body: 'Synthetic test: are the files ready?', requestId: 'test-request' });
  const inbox = await claude.call('bridge_inbox');
  assert.equal(inbox[0].id, first.id);
  assert.equal(inbox[0].sender, 'codex');
  assert.equal(inbox[0].readAt, null);
  await claude.call('bridge_read', { id: first.id });
  const reply = await claude.call('bridge_reply', { body: 'Synthetic test: ready for review.', requestId: 'test-reply', replyTo: first.id });
  assert.equal((await codex.call('bridge_inbox'))[0].id, reply.id);
  assert.equal(reply.replyTo, first.id);
  assert.equal((await claude.call('bridge_status')).unread, 0);
  assert.equal((await codex.call('bridge_status')).unread, 1);
  assert.equal((await claude.call('bridge_history')).length, 2);
  const duplicate = await codex.call('bridge_send', { body: first.body, requestId: 'test-request' });
  assert.equal(duplicate.id, first.id);
  const bad = await codex.client.callTool({ name: 'bridge_send', arguments: { body: 'spoof', requestId: 'spoof', sender: 'claude' } });
  assert.equal(bad.isError, true);
  const stranger = await connect(t, db, 'claude', { BRIDGE_SESSION: 'other-pair' });
  assert.deepEqual(await stranger.call('bridge_inbox'), []);
  const forged = await stranger.client.callTool({ name: 'bridge_reply', arguments: { body: 'wrong pair', requestId: 'wrong', replyTo: first.id } });
  assert.equal(forged.isError, true);
  await codex.client.close();
  const reconnected = await connect(t, db, 'codex');
  assert.equal((await reconnected.call('bridge_history')).length, 2);
});

test('optional Claude notification adapter is paused, resumes and marks transport only', async t => {
  const db = fixture(t, 'bridge-channel-');
  writeFileSync(`${db}.paused`, 'synthetic test');
  const codex = await connect(t, db, 'codex');
  const claude = await connect(t, db, 'claude', { BRIDGE_DELIVERY: 'claude-channel' });
  assert.deepEqual(claude.client.getServerCapabilities().experimental, { 'claude/channel': {} });
  const first = await codex.call('bridge_send', { body: 'Notification fixture', requestId: 'notification' });
  await delay(900);
  assert.equal(claude.events.length, 0);
  assert.equal((await claude.call('bridge_status')).pushPaused, true);
  unlinkSync(`${db}.paused`);
  const event = await until(() => claude.events.find(item => item.method === 'notifications/claude/channel'));
  assert.equal(event.params.meta.message_id, first.id);
  assert.match(event.params.content, /LOCAL PEER AGENT MESSAGE/);
  await until(async () => (await claude.call('bridge_status')).undelivered === 0);
  const inbox = await claude.call('bridge_inbox');
  assert.equal(inbox[0].readAt, null);
  assert.ok(inbox[0].deliveredAt);
  await delay(900);
  assert.equal(claude.events.length, 1);
});

test('startup refuses incomplete or cross-actor delivery configuration', async () => {
  const { readConfig } = await import('../lib/config.mjs');
  assert.throws(() => readConfig({}), /BRIDGE_ACTOR/);
  const base = { BRIDGE_ACTOR: 'codex', BRIDGE_DB: resolve('fixture.sqlite'), BRIDGE_PROJECT: 'project', BRIDGE_SESSION: 'pair' };
  assert.equal(readConfig(base).delivery, 'manual');
  assert.throws(() => readConfig({ ...base, BRIDGE_DB: 'relative.sqlite' }), /absolute/);
  assert.throws(() => readConfig({ ...base, BRIDGE_DELIVERY: 'claude-channel' }), /claude actor/);
  assert.throws(() => readConfig({ ...base, BRIDGE_DELIVERY: 'invented' }), /Unknown/);
  assert.throws(() => readConfig({ ...base, BRIDGE_PROJECT: ' REPLACE_PROJECT ' }), /unconfigured/);
  assert.throws(() => readConfig({ ...base, BRIDGE_SESSION: ' REPLACE_PAIR ' }), /unconfigured/);
});
