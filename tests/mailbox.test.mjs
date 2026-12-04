import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { Mailbox } from '../lib/mailbox.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'codex-claude-mailbox-'));
  const dbPath = join(directory, 'mailbox.sqlite');
  const opened = [];
  const open = (actor, extra = {}) => {
    const mailbox = new Mailbox({ dbPath, project: 'prototype', session: 'session-a', actor, ...extra });
    opened.push(mailbox);
    return mailbox;
  };
  t.after(() => {
    for (const mailbox of opened) mailbox.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { open, dbPath };
}

function expectCode(code) {
  return (error) => error instanceof Error && error.code === code;
}

test('two actors exchange messages and explicit replies with no automatic responses', (t) => {
  const { open } = fixture(t);
  const codex = open('codex');
  const claude = open('claude');
  const initial = codex.send({ body: '  Review the design.  ', requestId: 'request-1' });
  assert.deepEqual(Object.keys(initial).sort(), [
    'id', 'project', 'session', 'sender', 'recipient', 'body', 'replyTo', 'createdAt', 'readAt', 'deliveredAt', 'depth',
  ].sort());
  assert.equal(initial.body, 'Review the design.');
  assert.equal(initial.sender, 'codex');
  assert.equal(initial.recipient, 'claude');
  assert.equal(initial.replyTo, null);
  assert.equal(initial.depth, 0);
  assert.equal(initial.readAt, null);
  assert.equal(initial.deliveredAt, null);
  assert.ok(!Number.isNaN(Date.parse(initial.createdAt)));
  assert.deepEqual(codex.inbox(), []);
  assert.deepEqual(claude.inbox(), [initial]);
  assert.deepEqual(claude.inbox(), [initial], 'reading an inbox never marks messages read');
  assert.equal(codex.history().length, 1, 'inbox access does not generate a response');

  const reply = claude.send({ body: 'Looks good.', requestId: 'request-1', replyTo: initial.id });
  assert.equal(reply.depth, 1);
  assert.equal(reply.replyTo, initial.id);
  assert.equal(reply.sender, 'claude');
  assert.equal(reply.recipient, 'codex');
  assert.deepEqual(codex.inbox(), [reply]);
  assert.deepEqual(codex.history(), [initial, reply]);
  assert.deepEqual(claude.history(), codex.history());
});

test('transport delivery and reading are separate, idempotent incoming acknowledgments', (t) => {
  const { open } = fixture(t);
  const codex = open('codex');
  const claude = open('claude');
  const first = codex.send({ body: 'First', requestId: 'first' });
  const second = codex.send({ body: 'Second', requestId: 'second' });
  assert.deepEqual(claude.status(), { project: 'prototype', session: 'session-a', actor: 'claude', unread: 2, undelivered: 2 });
  assert.equal(codex.status().unread, 0);
  const delivered = claude.markDelivered({ id: first.id });
  assert.ok(delivered.deliveredAt);
  assert.equal(delivered.readAt, null);
  assert.equal(claude.markDelivered({ id: first.id }).deliveredAt, delivered.deliveredAt);
  assert.equal(claude.inbox().length, 2);
  assert.deepEqual(claude.pending().map((item) => item.id), [second.id]);
  assert.equal(claude.status().unread, 2);
  assert.equal(claude.status().undelivered, 1);

  const read = claude.read({ id: second.id });
  assert.ok(read.readAt);
  assert.equal(read.deliveredAt, null);
  assert.equal(claude.read({ id: second.id }).readAt, read.readAt);
  assert.deepEqual(claude.inbox().map((item) => item.id), [first.id]);
  assert.equal(claude.inbox({ unreadOnly: false }).length, 2);
  assert.deepEqual(claude.pending(), [], 'manual reading removes a message from automatic delivery eligibility');
  assert.equal(claude.status().unread, 1);
  assert.equal(claude.status().undelivered, 1);
  assert.throws(() => codex.read({ id: first.id }), expectCode('NOT_FOUND'));
  assert.throws(() => codex.markDelivered({ id: first.id }), expectCode('NOT_FOUND'));
});

test('manual reading prevents later automatic dispatch without claiming transport delivery', (t) => {
  const { open } = fixture(t);
  const codex = open('codex');
  const claude = open('claude');
  const message = codex.send({ body: 'Already reviewed manually', requestId: 'manual-read' });
  const pendingBeforeRead = claude.pending();
  assert.deepEqual(pendingBeforeRead, [message]);
  const read = claude.read({ id: message.id });
  assert.ok(read.readAt);
  assert.equal(read.deliveredAt, null);
  assert.deepEqual(claude.pending(), []);
  assert.equal(claude.claimDelivery({ id: pendingBeforeRead[0].id, owner: 'automatic-instance' }), false,
    'a stale pending snapshot cannot claim a message that has since been read');
  assert.equal(claude.status().unread, 0);
  assert.equal(claude.status().undelivered, 1, 'transport acceptance remains independent from reading');
  claude.close();
  const restarted = open('claude');
  assert.deepEqual(restarted.pending(), []);
  assert.equal(restarted.claimDelivery({ id: message.id, owner: 'later-instance' }), false);
  assert.deepEqual(restarted.history(), [read]);
});

test('project and session boundaries prevent forged reads, delivery, and replies', (t) => {
  const { open } = fixture(t);
  const codex = open('codex');
  const claude = open('claude');
  const foreignProject = open('claude', { project: 'another-project' });
  const foreignSession = open('claude', { session: 'another-session' });
  const secret = codex.send({ body: 'Scoped content', requestId: 'shared-id' });
  for (const foreign of [foreignProject, foreignSession]) {
    assert.deepEqual(foreign.inbox({ unreadOnly: false }), []);
    assert.deepEqual(foreign.pending(), []);
    assert.deepEqual(foreign.history(), []);
    assert.equal(foreign.status().unread, 0);
    assert.equal(foreign.status().undelivered, 0);
    assert.throws(() => foreign.read({ id: secret.id }), expectCode('NOT_FOUND'));
    assert.throws(() => foreign.markDelivered({ id: secret.id }), expectCode('NOT_FOUND'));
    assert.throws(() => foreign.send({ body: 'Forged reply', requestId: 'forged', replyTo: secret.id }), expectCode('NOT_FOUND'));
    const isolated = foreign.send({ body: 'Different scope', requestId: 'shared-id' });
    assert.notEqual(isolated.id, secret.id);
  }
  assert.throws(() => codex.send({ body: 'Self reply', requestId: 'self-reply', replyTo: secret.id }), expectCode('REPLY_NOT_ALLOWED'));
  assert.throws(() => claude.send({ body: 'Missing reply', requestId: 'missing', replyTo: 'missing' }), expectCode('NOT_FOUND'));
  assert.equal(claude.inbox()[0].readAt, null);
  assert.equal(claude.inbox()[0].deliveredAt, null);
  assert.equal(codex.history().length, 1);
  assert.throws(() => { claude.session = 'another-session'; }, TypeError);
  assert.equal(claude.session, 'session-a');
});

test('idempotency is scoped to sender, project, and session and detects conflicting retries', (t) => {
  const { open } = fixture(t);
  const codex = open('codex');
  const otherCodex = open('codex');
  const claude = open('claude');
  const first = codex.send({ body: 'Hello', requestId: 'same' });
  assert.deepEqual(otherCodex.send({ body: ' Hello ', requestId: 'same', replyTo: null }), first);
  assert.throws(() => otherCodex.send({ body: 'Changed', requestId: 'same' }), expectCode('IDEMPOTENCY_CONFLICT'));
  const otherActor = claude.send({ body: 'Response', requestId: 'same', replyTo: first.id });
  assert.notEqual(otherActor.id, first.id);
  assert.throws(() => codex.send({ body: 'Hello', requestId: 'same', replyTo: otherActor.id }), expectCode('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => claude.send({ body: 'Response', requestId: 'same' }), expectCode('IDEMPOTENCY_CONFLICT'));
  for (const extra of [{ project: 'another-project' }, { session: 'another-session' }]) {
    assert.notEqual(open('codex', extra).send({ body: 'Hello', requestId: 'same' }).id, first.id);
  }
  assert.equal(codex.history().length, 2);
  const read = claude.read({ id: first.id });
  assert.deepEqual(codex.send({ body: 'Hello', requestId: 'same' }), read, 'retry returns the existing message including current acknowledgment state');
});

test('reply chains permit depth eight and reject depth nine without partial writes', (t) => {
  const { open } = fixture(t);
  const actors = { codex: open('codex'), claude: open('claude') };
  let current = actors.codex.send({ body: 'Start', requestId: 'root' });
  for (let depth = 1; depth <= 8; depth += 1) {
    current = actors[current.recipient].send({ body: `Reply ${depth}`, requestId: `reply-${depth}`, replyTo: current.id });
    assert.equal(current.depth, depth);
  }
  const receiver = actors[current.recipient];
  assert.throws(() => receiver.send({ body: 'Too deep', requestId: 'over-budget', replyTo: current.id }), expectCode('DEPTH_LIMIT'));
  assert.equal(actors.codex.history().length, 9);
  assert.equal(receiver.send({ body: 'New independent topic', requestId: 'over-budget' }).depth, 0, 'failed transaction does not consume the requestId');
});

test('bounded lists retain insertion order even when timestamps match', (t) => {
  const { open } = fixture(t);
  const codex = open('codex');
  const claude = open('claude');
  for (let index = 0; index < 55; index += 1) codex.send({ body: `Message ${index}`, requestId: `${index}` });
  assert.equal(claude.inbox().length, 20);
  assert.equal(claude.pending().length, 20);
  assert.equal(codex.history().length, 50);
  assert.deepEqual(claude.inbox({ limit: 2 }).map((item) => item.body), ['Message 0', 'Message 1']);
  assert.deepEqual(claude.pending({ limit: 2 }).map((item) => item.body), ['Message 0', 'Message 1']);
  assert.deepEqual(codex.history({ limit: 2 }).map((item) => item.body), ['Message 53', 'Message 54']);
  assert.equal(claude.inbox({ limit: 100 }).length, 55);
});

test('malformed fields and limits are rejected without writing any messages', (t) => {
  const { open, dbPath } = fixture(t);
  for (const options of [
    undefined, null, [], {},
    { project: '', session: 's', actor: 'codex' },
    { project: 'p', session: ' ', actor: 'claude' },
    { project: 'p'.repeat(129), session: 's', actor: 'codex' },
    { project: 'p', session: 's'.repeat(129), actor: 'codex' },
    { project: 'p', session: 's', actor: 'external' },
    { project: 'p', session: 's', actor: 'codex', dbPath: '' },
    { project: 'p', session: 's', actor: 'codex', dbPath: ':memory:' },
  ]) {
    assert.throws(() => new Mailbox(options && { dbPath, ...options }), expectCode('VALIDATION_ERROR'));
  }
  const codex = open('codex');
  const claude = open('claude');
  for (const options of [
    undefined, null, [], {}, { body: 10, requestId: 'r' },
    { body: ' \n ', requestId: 'r' }, { body: 'a'.repeat(12001), requestId: 'r' },
    { body: 'Null\0body', requestId: 'r' },
    { body: 'Body', requestId: '' }, { body: 'Body', requestId: ' ' },
    { body: 'Body', requestId: 1 }, { body: 'Body', requestId: 'r'.repeat(129) },
    { body: 'Body', requestId: 'r', replyTo: '' }, { body: 'Body', requestId: 'r', replyTo: 3 },
  ]) assert.throws(() => codex.send(options), expectCode('VALIDATION_ERROR'));
  for (const method of ['inbox', 'pending', 'history']) {
    for (const limit of [0, -1, 101, 1.5, '2', null, NaN, Infinity]) {
      assert.throws(() => claude[method]({ limit }), expectCode('VALIDATION_ERROR'));
    }
    assert.throws(() => claude[method](null), expectCode('VALIDATION_ERROR'));
    assert.throws(() => claude[method]([]), expectCode('VALIDATION_ERROR'));
  }
  for (const unreadOnly of [null, 1, 'true']) assert.throws(() => claude.inbox({ unreadOnly }), expectCode('VALIDATION_ERROR'));
  for (const method of ['read', 'markDelivered']) {
    for (const options of [undefined, null, [], {}, { id: '' }, { id: 1 }]) {
      assert.throws(() => claude[method](options), expectCode('VALIDATION_ERROR'));
    }
  }
  assert.equal(codex.history().length, 0);
  const maximum = codex.send({ body: 'a'.repeat(12000), requestId: 'r'.repeat(128) });
  assert.equal(maximum.body.length, 12000);
});

test('messages and acknowledgments survive close and reopen', (t) => {
  const { open } = fixture(t);
  const codex = open('codex');
  const claude = open('claude');
  const first = codex.send({ body: 'Keep me', requestId: 'durable' });
  claude.markDelivered({ id: first.id });
  const acknowledged = claude.read({ id: first.id });
  const reply = claude.send({ body: 'Durable reply', requestId: 'reply', replyTo: first.id });
  codex.close();
  claude.close();
  codex.close();
  assert.throws(() => codex.status(), expectCode('MAILBOX_CLOSED'));

  const reopenedCodex = open('codex');
  const reopenedClaude = open('claude');
  assert.deepEqual(reopenedCodex.history(), [acknowledged, reply]);
  assert.deepEqual(reopenedCodex.send({ body: 'Keep me', requestId: 'durable' }), acknowledged);
  assert.deepEqual(reopenedClaude.inbox(), []);
  assert.deepEqual(reopenedClaude.pending(), []);
  assert.deepEqual(reopenedCodex.pending(), [reply]);
  assert.equal(reopenedClaude.status().unread, 0);
});

test('independent SQLite connections observe committed writes, WAL, and schema version', (t) => {
  const { open, dbPath } = fixture(t);
  const firstCodex = open('codex');
  const secondCodex = open('codex');
  const claude = open('claude');
  const raw = new DatabaseSync(dbPath);
  try {
    assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 2);
    for (let index = 0; index < 10; index += 1) {
      const sender = index % 2 ? firstCodex : secondCodex;
      const message = sender.send({ body: `Connection ${index}`, requestId: `connection-${index}` });
      assert.equal(claude.inbox({ limit: 100 }).at(-1).id, message.id);
      claude.read({ id: message.id });
      assert.ok(sender.history().at(-1).readAt);
    }
    assert.equal(raw.prepare('SELECT count(*) AS count FROM bridge_messages').get().count, 10);
  } finally {
    raw.close();
  }
});

test('newer schema versions are refused and are not downgraded', (t) => {
  const { open, dbPath } = fixture(t);
  const mailbox = open('codex');
  mailbox.send({ body: 'Preserve me', requestId: 'preserve' });
  mailbox.close();
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec('PRAGMA user_version = 99');
    assert.throws(() => open('claude'), expectCode('UNSUPPORTED_SCHEMA_VERSION'));
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 99);
    assert.equal(raw.prepare('SELECT count(*) AS count FROM bridge_messages').get().count, 1);
  } finally {
    raw.close();
  }
});

test('delivery leases are exclusive across two connections and support retry, release, and delivery', (t) => {
  const { open } = fixture(t);
  const codex = open('codex');
  const firstClaude = open('claude');
  const secondClaude = open('claude');
  const message = codex.send({ body: 'Deliver once', requestId: 'lease' });
  const id = message.id;

  assert.equal(firstClaude.claimDelivery({ id, owner: 'instance-a' }), true);
  assert.equal(secondClaude.claimDelivery({ id, owner: 'instance-b' }), false);
  assert.equal(firstClaude.claimDelivery({ id, owner: 'instance-a' }), true, 'same owner can renew its lease');
  assert.equal(secondClaude.releaseDelivery({ id, owner: 'instance-b' }), false);
  assert.throws(() => secondClaude.markDelivered({ id, owner: 'instance-b' }), expectCode('DELIVERY_LEASE_MISMATCH'));
  assert.deepEqual(secondClaude.pending(), [message], 'pending includes leased, undelivered messages');
  assert.equal(firstClaude.releaseDelivery({ id, owner: 'instance-a' }), true);
  assert.equal(firstClaude.releaseDelivery({ id, owner: 'instance-a' }), false);
  assert.equal(secondClaude.claimDelivery({ id, owner: 'instance-b' }), true);
  assert.equal(firstClaude.claimDelivery({ id, owner: 'instance-a' }), false);
  const delivered = secondClaude.markDelivered({ id, owner: 'instance-b' });
  assert.ok(delivered.deliveredAt);
  assert.equal(delivered.readAt, null);
  assert.equal(firstClaude.claimDelivery({ id, owner: 'instance-a' }), false);
  assert.equal(secondClaude.claimDelivery({ id, owner: 'instance-b' }), false);
  assert.equal(secondClaude.releaseDelivery({ id, owner: 'instance-b' }), false, 'delivery clears the lease');
  assert.deepEqual(firstClaude.markDelivered({ id }), delivered, 'legacy acknowledgment remains idempotent');
});

test('expired delivery leases can be reclaimed and a stale owner cannot acknowledge them', (t) => {
  const { open, dbPath } = fixture(t);
  const codex = open('codex');
  const firstClaude = open('claude');
  const secondClaude = open('claude');
  const { id } = codex.send({ body: 'Retry after interruption', requestId: 'expiry' });
  assert.equal(firstClaude.claimDelivery({ id, owner: 'old-instance' }), true);
  const raw = new DatabaseSync(dbPath);
  try {
    raw.prepare('UPDATE bridge_messages SET delivery_lease_until = ? WHERE id = ?').run(Date.now() - 1, id);
  } finally {
    raw.close();
  }
  assert.throws(() => firstClaude.markDelivered({ id, owner: 'old-instance' }), expectCode('DELIVERY_LEASE_MISMATCH'));
  assert.equal(secondClaude.claimDelivery({ id, owner: 'new-instance' }), true);
  assert.equal(firstClaude.releaseDelivery({ id, owner: 'old-instance' }), false);
  assert.throws(() => firstClaude.markDelivered({ id, owner: 'old-instance' }), expectCode('DELIVERY_LEASE_MISMATCH'));
  assert.ok(secondClaude.markDelivered({ id, owner: 'new-instance' }).deliveredAt);
});

test('delivery leases enforce project, session, incoming actor, and input boundaries', (t) => {
  const { open } = fixture(t);
  const codex = open('codex');
  const claude = open('claude');
  const { id } = codex.send({ body: 'Scoped lease', requestId: 'scoped' });
  claude.claimDelivery({ id, owner: 'real-owner' });
  for (const foreign of [codex, open('claude', { project: 'other' }), open('claude', { session: 'other' })]) {
    assert.equal(foreign.claimDelivery({ id, owner: 'real-owner' }), false);
    assert.equal(foreign.releaseDelivery({ id, owner: 'real-owner' }), false);
    assert.throws(() => foreign.markDelivered({ id, owner: 'real-owner' }), expectCode('NOT_FOUND'));
  }
  for (const method of ['claimDelivery', 'releaseDelivery']) {
    for (const options of [null, [], {}, { id }, { id, owner: '' }, { id, owner: ' ' }, { id, owner: 3 }, { id: '', owner: 'owner' }]) {
      assert.throws(() => claude[method](options), expectCode('VALIDATION_ERROR'));
    }
  }
  for (const ttlMs of [0, -1, 1.5, NaN, Infinity, '1000', null, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => claude.claimDelivery({ id, owner: 'owner', ttlMs }), expectCode('VALIDATION_ERROR'));
  }
  assert.throws(() => claude.markDelivered({ id, owner: null }), expectCode('VALIDATION_ERROR'));
  assert.equal(claude.claimDelivery({ id, owner: 'pretender' }), false);
  assert.ok(claude.markDelivered({ id }).deliveredAt, 'legacy no-owner delivery remains supported');
});

test('schema version one upgrades to delivery leases without changing existing messages', (t) => {
  const { open, dbPath } = fixture(t);
  const codex = open('codex');
  const message = codex.send({ body: 'Existing version one message', requestId: 'old-message' });
  codex.close();
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec(`
      ALTER TABLE bridge_messages DROP COLUMN delivery_lease_owner;
      ALTER TABLE bridge_messages DROP COLUMN delivery_lease_until;
      PRAGMA user_version = 1;
    `);
  } finally {
    raw.close();
  }
  const claude = open('claude');
  assert.deepEqual(claude.inbox(), [message]);
  assert.equal(claude.claimDelivery({ id: message.id, owner: 'upgraded-instance' }), true);
  assert.ok(claude.markDelivered({ id: message.id, owner: 'upgraded-instance' }).deliveredAt);
  const upgraded = new DatabaseSync(dbPath);
  try {
    assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 2);
  } finally {
    upgraded.close();
  }
});

test('simultaneous claims on independent worker connections produce exactly one owner', { timeout: 15_000 }, async (t) => {
  const { open, dbPath } = fixture(t);
  const codex = open('codex');
  const { id } = codex.send({ body: 'Concurrent delivery', requestId: 'concurrent' });
  const workerSource = `
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.moduleUrl).then(({ Mailbox }) => {
      const mailbox = new Mailbox({ dbPath: workerData.dbPath, project: 'prototype', session: 'session-a', actor: 'claude' });
      parentPort.once('message', () => {
        let claimed;
        try { claimed = mailbox.claimDelivery({ id: workerData.id, owner: workerData.owner }); }
        finally { mailbox.close(); }
        parentPort.postMessage({ claimed });
      });
      parentPort.postMessage({ ready: true });
    });
  `;
  const workers = ['worker-a', 'worker-b'].map((owner) => new Worker(workerSource, {
    eval: true,
    workerData: { dbPath, id, owner, moduleUrl: new URL('../lib/mailbox.mjs', import.meta.url).href },
  }));
  try {
    const ready = await Promise.all(workers.map((worker) => once(worker, 'message')));
    assert.ok(ready.every(([message]) => message.ready));
    const results = workers.map((worker) => once(worker, 'message'));
    const exits = workers.map((worker) => once(worker, 'exit'));
    for (const worker of workers) worker.postMessage('claim');
    const claims = await Promise.all(results);
    await Promise.all(exits);
    assert.deepEqual(claims.map(([message]) => message.claimed).sort(), [false, true]);
    const claude = open('claude');
    assert.equal(claude.claimDelivery({ id, owner: 'later-instance' }), false, 'lease survives both worker connections closing');
    const winner = claims[0][0].claimed ? 'worker-a' : 'worker-b';
    assert.ok(claude.markDelivered({ id, owner: winner }).deliveredAt);
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
});
