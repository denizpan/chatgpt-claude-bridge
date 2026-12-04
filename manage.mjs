import { existsSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

const dbPath = process.env.BRIDGE_DB;
if (!dbPath || !isAbsolute(dbPath)) throw new Error('Set BRIDGE_DB to the absolute database path first.');
const marker = `${dbPath}.paused`;
const command = process.argv[2] || 'status';
if (command === 'pause') {
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, `Paused by local operator at ${new Date().toISOString()}\n`, { mode: 0o600 });
} else if (command === 'resume') {
  if (existsSync(marker)) unlinkSync(marker);
} else if (command !== 'status') {
  throw new Error('Use status, pause, or resume.');
}
console.log(JSON.stringify({ pushPaused: existsSync(marker), note: 'Pause stops new automatic deliveries; an in-flight message may already have been accepted. Stored messages are retained.' }));
