#!/usr/bin/env node
import path from 'node:path';
import { loadDataset } from '../src/dataset.mjs';
import { diffCodebooks, exportCodebook, previewRows } from '../src/codebook.mjs';
import { startHttpServer } from '../src/mcp.mjs';
import { resolveWorkspaceRoot, writeWorkspaceText } from '../src/workspace.mjs';

const HELP = [
  'sav-dta - local SPSS SAV and Stata DTA codebooks, bounded previews, wave diffs, and MCP HTTP service',
  '',
  'Usage:',
  '  sav-dta codebook <file> [--workspace DIR]',
  '  sav-dta preview <file> [--limit 25] [--redact col1,email,name] [--workspace DIR]',
  '  sav-dta diff <fileA> <fileB> [--workspace DIR]',
  '  sav-dta export-codebook <file> --out <relative.csv|relative.md> [--format csv|md] [--overwrite] [--workspace DIR]',
  '  sav-dta serve [--host 127.0.0.1] [--port 0] [--token TOKEN] [--allow-remote] [--workspace DIR]',
  '',
  'Paths are relative to --workspace, MCP_WORKSPACE_ROOT, or the current directory.',
  'Preview returns at most 100 rows and automatically redacts likely respondent identifiers.',
].join('\n');

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--overwrite') flags.overwrite = true;
    else if (value === '--allow-remote') flags.allowRemote = true;
    else if (value.startsWith('--')) {
      const key = value.slice(2);
      if (!['workspace', 'limit', 'redact', 'out', 'format', 'host', 'port', 'token'].includes(key)) throw new Error(`Unknown option: ${value}`);
      const next = argv[++index];
      if (!next || next.startsWith('--')) throw new Error(`Missing value for ${value}`);
      flags[key] = next;
    } else positionals.push(value);
  }
  return { positionals, flags };
}

function printJson(value) { process.stdout.write(JSON.stringify(value, null, 2) + '\n'); }

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const [command, ...rest] = positionals;
  if (!command || ['help', '--help', '-h'].includes(command)) { process.stdout.write(HELP + '\n'); return; }
  const workspaceRoot = await resolveWorkspaceRoot({ root: flags.workspace ? path.resolve(flags.workspace) : undefined, cliMode: true });
  const context = { workspaceRoot, cliMode: true };
  if (command === 'serve') {
    const port = flags.port === undefined ? 0 : Number(flags.port);
    const instance = await startHttpServer({ host: flags.host || '127.0.0.1', port, token: flags.token, allowRemote: flags.allowRemote, workspaceRoot });
    const stop = () => instance.server.close(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    await new Promise(() => {});
    return;
  }
  if (command === 'codebook') {
    if (rest.length !== 1) throw new Error('codebook requires one input file.');
    const { codebook, file } = await loadDataset(rest[0], context);
    printJson({ ...codebook, fileSizeBytes: file.size });
    return;
  }
  if (command === 'preview') {
    if (rest.length !== 1) throw new Error('preview requires one input file.');
    const limit = flags.limit === undefined ? 25 : Number(flags.limit);
    const { parsed, codebook } = await loadDataset(rest[0], context, { rows: true, limit });
    printJson({ sourcePath: codebook.sourcePath, ...previewRows(parsed, { limit, redactColumns: flags.redact || [] }) });
    return;
  }
  if (command === 'diff') {
    if (rest.length !== 2) throw new Error('diff requires two input files.');
    const [left, right] = await Promise.all([loadDataset(rest[0], context), loadDataset(rest[1], context)]);
    left.codebook.sha256 = left.file.sha256;
    right.codebook.sha256 = right.file.sha256;
    printJson(diffCodebooks(left.codebook, right.codebook));
    return;
  }
  if (command === 'export-codebook') {
    if (rest.length !== 1 || !flags.out) throw new Error('export-codebook requires one input file and --out <relative.csv|relative.md>.');
    const { codebook } = await loadDataset(rest[0], context);
    const format = flags.format || (flags.out.toLowerCase().endsWith('.csv') ? 'csv' : 'md');
    const artifact = exportCodebook(codebook, format);
    printJson({ format, ...await writeWorkspaceText(flags.out, artifact, { root: workspaceRoot, overwrite: flags.overwrite === true }) });
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

main().catch(error => {
  process.stderr.write(`sav-dta: ${error?.message || String(error)}\n`);
  process.exitCode = 2;
});
