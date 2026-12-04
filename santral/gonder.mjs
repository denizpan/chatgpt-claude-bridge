// Köprüye komut satırından mesaj bırakır. Köprü araçları yüklü olmayan oturumlar ve elle deneme içindir.
// Mesaj metni dosyadan ya da standart girdiden okunur; komut satırına yazılmaz.
//
//   node gonder.mjs --from claude --file mesaj.txt
//   node gonder.mjs --from codex --reply-to <mesaj kimliği> < yanit.txt
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Mailbox } from '../lib/mailbox.mjs';
import { loadConfig } from './santral.mjs';

const argv = process.argv.slice(2);
const value = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
const from = value('--from');
if (from !== 'claude' && from !== 'codex') {
  console.error('Kullanım: node gonder.mjs --from claude|codex [--reply-to <kimlik>] [--file <dosya>]  (dosya yoksa standart girdi okunur)');
  process.exit(2);
}
const file = value('--file');
const body = readFileSync(file ?? 0, 'utf8').replace(/^﻿/u, '');
const cfg = loadConfig();
const mailbox = new Mailbox({ dbPath: cfg.dbPath, project: cfg.project, session: cfg.session, actor: from });
try {
  const sent = mailbox.send({
    body,
    requestId: value('--request-id') ?? `${from}-${new Date().toISOString().slice(0, 19).replace(/[:T]/gu, '-')}-${randomUUID().slice(0, 8)}`,
    replyTo: value('--reply-to'),
  });
  console.log(JSON.stringify({ id: sent.id, sender: sent.sender, recipient: sent.recipient, createdAt: sent.createdAt, depth: sent.depth }));
} finally {
  mailbox.close();
}
