import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const SCHEMA_VERSION = 2;
const MAX_DEPTH = 8;
const MAX_BODY_LENGTH = 12_000;
const MAX_IDENTIFIER_LENGTH = 128;

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw failure('VALIDATION_ERROR', `${label} must be an object.`);
  }
  return value;
}

function identifier(value, label) {
  if (typeof value !== 'string') {
    throw failure('VALIDATION_ERROR', `${label} must be a string.`);
  }
  const normalized = value.trim();
  if (normalized.length < 1 || normalized.length > MAX_IDENTIFIER_LENGTH || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    throw failure('VALIDATION_ERROR', `${label} must contain 1 to ${MAX_IDENTIFIER_LENGTH} characters and no control characters.`);
  }
  return normalized;
}

function limitValue(value, fallback) {
  const limit = value === undefined ? fallback : value;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw failure('VALIDATION_ERROR', 'limit must be an integer from 1 to 100.');
  }
  return limit;
}

function messageFromRow(row) {
  return {
    id: row.id,
    project: row.project,
    session: row.session,
    sender: row.sender,
    recipient: row.recipient,
    body: row.body,
    replyTo: row.reply_to,
    createdAt: row.created_at,
    readAt: row.read_at,
    deliveredAt: row.delivered_at,
    depth: row.depth,
  };
}

/** A durable, synchronous mailbox bound to one actor, project, and session. */
export class Mailbox {
  #db;
  #project;
  #session;
  #actor;
  #closed = false;

  constructor(options) {
    const { dbPath, project, session, actor } = object(options, 'Mailbox options');
    this.#project = identifier(project, 'project');
    this.#session = identifier(session, 'session');
    if (actor !== 'codex' && actor !== 'claude') {
      throw failure('VALIDATION_ERROR', 'actor must be codex or claude.');
    }
    this.#actor = actor;
    if (typeof dbPath !== 'string' || !dbPath.trim() || dbPath.includes('\0')) {
      throw failure('VALIDATION_ERROR', 'dbPath must be a nonempty filesystem path.');
    }
    if (dbPath === ':memory:') {
      throw failure('VALIDATION_ERROR', 'dbPath must point to a durable database file.');
    }

    const path = resolve(dbPath);
    mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      this.#transaction(() => {
        const { user_version: version } = this.#db.prepare('PRAGMA user_version').get();
        if (version > SCHEMA_VERSION) {
          throw failure('UNSUPPORTED_SCHEMA_VERSION', `Database schema ${version} is newer than supported schema ${SCHEMA_VERSION}.`);
        }
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS bridge_messages (
            sequence INTEGER PRIMARY KEY,
            id TEXT NOT NULL UNIQUE,
            project TEXT NOT NULL CHECK(length(project) BETWEEN 1 AND 128),
            session TEXT NOT NULL CHECK(length(session) BETWEEN 1 AND 128),
            sender TEXT NOT NULL CHECK(sender IN ('codex', 'claude')),
            recipient TEXT NOT NULL CHECK(recipient IN ('codex', 'claude') AND recipient <> sender),
            body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 12000),
            request_id TEXT NOT NULL CHECK(length(request_id) BETWEEN 1 AND 128),
            reply_to TEXT REFERENCES bridge_messages(id),
            created_at TEXT NOT NULL,
            read_at TEXT,
            delivered_at TEXT,
            depth INTEGER NOT NULL CHECK(depth BETWEEN 0 AND 8),
            UNIQUE(project, session, sender, request_id),
            CHECK((reply_to IS NULL AND depth = 0) OR (reply_to IS NOT NULL AND depth > 0))
          );
          CREATE INDEX IF NOT EXISTS bridge_messages_incoming
            ON bridge_messages(project, session, recipient, sequence);
          CREATE INDEX IF NOT EXISTS bridge_messages_history
            ON bridge_messages(project, session, sequence);
        `);
        if (version < 2) {
          this.#db.exec(`
            ALTER TABLE bridge_messages ADD COLUMN delivery_lease_owner TEXT;
            ALTER TABLE bridge_messages ADD COLUMN delivery_lease_until INTEGER;
          `);
        }
        this.#db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      });
    } catch (error) {
      this.#db.close();
      this.#closed = true;
      throw error;
    }
  }

  get project() { return this.#project; }
  get session() { return this.#session; }
  get actor() { return this.#actor; }

  #ensureOpen() {
    if (this.#closed) throw failure('MAILBOX_CLOSED', 'Mailbox is closed.');
  }

  #transaction(operation) {
    this.#ensureOpen();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }

  send(options) {
    this.#ensureOpen();
    const { body, requestId, replyTo } = object(options, 'send options');
    if (typeof body !== 'string') {
      throw failure('VALIDATION_ERROR', 'body must be a string.');
    }
    const normalizedBody = body.trim();
    if (normalizedBody.length < 1 || normalizedBody.length > MAX_BODY_LENGTH || normalizedBody.includes('\0')) {
      throw failure('VALIDATION_ERROR', `body must contain 1 to ${MAX_BODY_LENGTH} characters and no null characters.`);
    }
    const normalizedRequestId = identifier(requestId, 'requestId');
    const normalizedReplyTo = replyTo === undefined || replyTo === null ? null : identifier(replyTo, 'replyTo');

    return this.#transaction(() => {
      const existing = this.#db.prepare(`
        SELECT * FROM bridge_messages
        WHERE project = ? AND session = ? AND sender = ? AND request_id = ?
      `).get(this.#project, this.#session, this.#actor, normalizedRequestId);
      if (existing) {
        if (existing.body !== normalizedBody || existing.reply_to !== normalizedReplyTo) {
          throw failure('IDEMPOTENCY_CONFLICT', 'requestId was already used for a different body or replyTo.');
        }
        return messageFromRow(existing);
      }

      let depth = 0;
      if (normalizedReplyTo !== null) {
        const parent = this.#db.prepare(`
          SELECT sender, recipient, depth FROM bridge_messages
          WHERE id = ? AND project = ? AND session = ?
        `).get(normalizedReplyTo, this.#project, this.#session);
        if (!parent) throw failure('NOT_FOUND', 'Reply target was not found in this project and session.');
        if (parent.sender === this.#actor || parent.recipient !== this.#actor) {
          throw failure('REPLY_NOT_ALLOWED', 'Replies must target a message received from the other actor.');
        }
        depth = parent.depth + 1;
        if (depth > MAX_DEPTH) {
          throw failure('DEPTH_LIMIT', `A reply chain cannot exceed depth ${MAX_DEPTH}.`);
        }
      }

      const row = this.#db.prepare(`
        INSERT INTO bridge_messages
          (id, project, session, sender, recipient, body, request_id, reply_to, created_at, depth)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING *
      `).get(
        randomUUID(), this.#project, this.#session, this.#actor,
        this.#actor === 'codex' ? 'claude' : 'codex', normalizedBody,
        normalizedRequestId, normalizedReplyTo, new Date().toISOString(), depth,
      );
      return messageFromRow(row);
    });
  }

  inbox(options = {}) {
    this.#ensureOpen();
    const { limit, unreadOnly = true } = object(options, 'inbox options');
    const count = limitValue(limit, 20);
    if (typeof unreadOnly !== 'boolean') {
      throw failure('VALIDATION_ERROR', 'unreadOnly must be a boolean.');
    }
    return this.#db.prepare(`
      SELECT * FROM bridge_messages
      WHERE project = ? AND session = ? AND recipient = ?
        AND (? = 0 OR read_at IS NULL)
      ORDER BY sequence ASC LIMIT ?
    `).all(this.#project, this.#session, this.#actor, unreadOnly ? 1 : 0, count).map(messageFromRow);
  }

  read(options) {
    return this.#markIncoming(options, 'read_at');
  }

  /** Transport acceptance only. It does not imply a person has read the message. */
  markDelivered(options) {
    this.#ensureOpen();
    const { owner } = object(options, 'message options');
    const leaseOwner = owner === undefined ? null : identifier(owner, 'owner');
    return this.#markIncoming(options, 'delivered_at', leaseOwner);
  }

  #markIncoming(options, column, leaseOwner = null) {
    this.#ensureOpen();
    const id = identifier(object(options, 'message options').id, 'id');
    return this.#transaction(() => {
      if (leaseOwner !== null) {
        const current = this.#db.prepare(`
          SELECT delivery_lease_owner, delivery_lease_until FROM bridge_messages
          WHERE id = ? AND project = ? AND session = ? AND recipient = ?
        `).get(id, this.#project, this.#session, this.#actor);
        if (!current) throw failure('NOT_FOUND', 'Incoming message was not found in this project and session.');
        if (current.delivery_lease_owner !== leaseOwner || current.delivery_lease_until <= Date.now()) {
          throw failure('DELIVERY_LEASE_MISMATCH', 'A matching, unexpired delivery lease is required.');
        }
      }
      // column is a private constant selected by read() or markDelivered().
      const clearLease = column === 'delivered_at' ? ', delivery_lease_owner = NULL, delivery_lease_until = NULL' : '';
      const row = this.#db.prepare(`
        UPDATE bridge_messages SET ${column} = COALESCE(${column}, ?) ${clearLease}
        WHERE id = ? AND project = ? AND session = ? AND recipient = ?
        RETURNING *
      `).get(new Date().toISOString(), id, this.#project, this.#session, this.#actor);
      if (!row) throw failure('NOT_FOUND', 'Incoming message was not found in this project and session.');
      return messageFromRow(row);
    });
  }

  /** Atomically reserve one unread incoming message for a transport instance. */
  claimDelivery(options) {
    this.#ensureOpen();
    const { id, owner, ttlMs = 60_000 } = object(options, 'delivery lease options');
    const messageId = identifier(id, 'id');
    const leaseOwner = identifier(owner, 'owner');
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) {
      throw failure('VALIDATION_ERROR', 'ttlMs must be a positive safe integer whose expiry is a safe integer.');
    }
    return this.#transaction(() => {
      const now = Date.now();
      if (!Number.isSafeInteger(now + ttlMs)) {
        throw failure('VALIDATION_ERROR', 'ttlMs must be a positive safe integer whose expiry is a safe integer.');
      }
      const result = this.#db.prepare(`
        UPDATE bridge_messages SET delivery_lease_owner = ?, delivery_lease_until = ?
        WHERE id = ? AND project = ? AND session = ? AND recipient = ?
          AND delivered_at IS NULL AND read_at IS NULL
          AND (delivery_lease_owner IS NULL OR delivery_lease_until <= ? OR delivery_lease_owner = ?)
      `).run(leaseOwner, now + ttlMs, messageId, this.#project, this.#session, this.#actor, now, leaseOwner);
      return result.changes === 1;
    });
  }

  /** Release only this transport instance's lease, including an expired lease. */
  releaseDelivery(options) {
    this.#ensureOpen();
    const { id, owner } = object(options, 'delivery lease options');
    const messageId = identifier(id, 'id');
    const leaseOwner = identifier(owner, 'owner');
    return this.#transaction(() => {
      const result = this.#db.prepare(`
        UPDATE bridge_messages SET delivery_lease_owner = NULL, delivery_lease_until = NULL
        WHERE id = ? AND project = ? AND session = ? AND recipient = ? AND delivery_lease_owner = ?
      `).run(messageId, this.#project, this.#session, this.#actor, leaseOwner);
      return result.changes === 1;
    });
  }

  history(options = {}) {
    this.#ensureOpen();
    const count = limitValue(object(options, 'history options').limit, 50);
    return this.#db.prepare(`
      SELECT * FROM (
        SELECT * FROM bridge_messages WHERE project = ? AND session = ?
        ORDER BY sequence DESC LIMIT ?
      ) ORDER BY sequence ASC
    `).all(this.#project, this.#session, count).map(messageFromRow);
  }

  /** Incoming messages still eligible for automatic delivery, including leased ones. */
  pending(options = {}) {
    this.#ensureOpen();
    const count = limitValue(object(options, 'pending options').limit, 20);
    return this.#db.prepare(`
      SELECT * FROM bridge_messages
      WHERE project = ? AND session = ? AND recipient = ? AND delivered_at IS NULL AND read_at IS NULL
      ORDER BY sequence ASC LIMIT ?
    `).all(this.#project, this.#session, this.#actor, count).map(messageFromRow);
  }

  /** undelivered counts absent transport acceptance, including manually read messages. */
  status() {
    this.#ensureOpen();
    const counts = this.#db.prepare(`
      SELECT COALESCE(SUM(read_at IS NULL), 0) AS unread,
        COALESCE(SUM(delivered_at IS NULL), 0) AS undelivered
      FROM bridge_messages WHERE project = ? AND session = ? AND recipient = ?
    `).get(this.#project, this.#session, this.#actor);
    return { project: this.#project, session: this.#session, actor: this.#actor, unread: counts.unread, undelivered: counts.undelivered };
  }

  close() {
    if (!this.#closed) {
      this.#db.close();
      this.#closed = true;
    }
  }
}
