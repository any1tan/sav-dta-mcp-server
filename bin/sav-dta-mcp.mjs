#!/usr/bin/env node
import path from 'node:path';
import { serveStdio, startHttpServer } from '../src/mcp.mjs';
import { resolveWorkspaceRoot } from '../src/workspace.mjs';

function parseArgs(argv) {
  const values = {};
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--allow-remote') values.allowRemote = true;
    else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (!['workspace', 'host', 'port', 'token'].includes(key)) throw new Error(`Unknown option: ${arg}`);
      const next = argv[++index];
      if (!next || next.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      values[key] = next;
    } else positionals.push(arg);
  }
  return { values, positionals };
}

async function main() {
  const { values, positionals } = parseArgs(process.argv.slice(2));
  const workspaceRoot = await resolveWorkspaceRoot({ root: values.workspace ? path.resolve(values.workspace) : undefined });
  const context = { workspaceRoot, cliMode: true };
  const mode = positionals[0] === 'http' ? 'http' : 'stdio';
  if (mode === 'stdio') { await serveStdio({ context }); return; }
  const port = values.port === undefined ? 0 : Number(values.port);
  const instance = await startHttpServer({ host: values.host || '127.0.0.1', port, token: values.token, allowRemote: values.allowRemote, workspaceRoot });
  const stop = () => instance.server.close(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await new Promise(() => {});
}

main().catch(error => {
  process.stderr.write(`sav-dta-mcp: ${error?.message || String(error)}\n`);
  process.exitCode = 2;
});
