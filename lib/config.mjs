import { isAbsolute, resolve } from 'node:path';

export function readConfig(env = process.env) {
  const required = name => {
    const value = typeof env[name] === 'string' ? env[name].trim() : '';
    if (!value) throw new Error(`${name} must be set explicitly`);
    if (value.startsWith('REPLACE_')) throw new Error(`${name} is an unconfigured template value`);
    return value;
  };
  const actor = required('BRIDGE_ACTOR');
  if (!['codex', 'claude'].includes(actor)) throw new Error('BRIDGE_ACTOR must be codex or claude');
  const dbPath = required('BRIDGE_DB');
  if (!isAbsolute(dbPath)) throw new Error('BRIDGE_DB must be an absolute local path');
  if (dbPath.startsWith('\\\\') || dbPath.startsWith('//')) throw new Error('BRIDGE_DB must be on a local disk');
  const project = required('BRIDGE_PROJECT');
  const session = required('BRIDGE_SESSION');
  const delivery = env.BRIDGE_DELIVERY || 'manual';
  if (!['manual', 'claude-channel', 'codex-queue'].includes(delivery)) throw new Error('Unknown BRIDGE_DELIVERY mode');
  if (delivery === 'claude-channel' && actor !== 'claude') throw new Error('Claude channel requires the claude actor');
  if (delivery === 'codex-queue' && actor !== 'codex') throw new Error('Codex queue requires the codex actor');
  return {
    actor, project, session, dbPath: resolve(dbPath), delivery,
    codexExecutable: env.BRIDGE_CODEX_EXE,
    codexThread: env.BRIDGE_CODEX_THREAD,
    workspace: env.BRIDGE_WORKSPACE,
  };
}
