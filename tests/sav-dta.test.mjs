import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { createDta114Fixture, createDta118Fixture, createSavFixture } from '../src/fixtures.mjs';
import { parseSav } from '../src/sav.mjs';
import { decodeExtendedMissing, parseDta } from '../src/dta.mjs';
import { diffCodebooks, digestBuffer, exportCodebook, inspectCodebook, previewRows } from '../src/codebook.mjs';
import { loadDataset } from '../src/dataset.mjs';
import { createJsonRpcHandler, serveStdio, startHttpServer, TOOLS } from '../src/mcp.mjs';
import { hashWorkspaceFile, pathParts, readWorkspaceBuffer, resolveWorkspaceRoot, writeWorkspaceText } from '../src/workspace.mjs';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const sampleSav = await readFile(path.join(root, 'samples/sample-survey.sav'));
const sampleDta = await readFile(path.join(root, 'samples/sample-panel.dta'));
const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const serverJson = JSON.parse(await readFile(path.join(root, 'server.json'), 'utf8'));

test('package is ESM for Node 22+ with no runtime dependencies', () => {
  assert.equal(packageJson.type, 'module');
  assert.equal(packageJson.engines.node, '>=22');
  assert.equal(packageJson.dependencies, undefined);
  assert.equal(packageJson.devDependencies, undefined);
});

test('server.json has the requested MCP name, schema, repository, and bounded description', () => {
  assert.equal(serverJson.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(serverJson.name, 'io.github.any1tan/sav-dta-mcp');
  assert.ok(serverJson.description.length <= 100);
  assert.equal(serverJson.repository.url, 'https://github.com/any1tan/sav-dta-mcp-server');
  assert.equal(serverJson.packages[0].identifier, '@any1tan/sav-dta-mcp');
  assert.equal(serverJson.packages[0].transport.type, 'stdio');
});

test('SAV fixture signature and declared version are recognized', () => {
  assert.equal(sampleSav.subarray(0, 4).toString('ascii'), '$FL2');
  assert.equal(parseSav(sampleSav).formatVersion, 2);
});

test('SAV uncompressed observation rows decode numeric and fixed-string variables', () => {
  const parsed = parseSav(createSavFixture(), { includeRows: true, limit: 10 });
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.rows[0].respondent_id, 1001);
  assert.equal(parsed.rows[0].email, 'r1@example.test');
});

test('SAV bytecode-compressed observation rows decode controls and literals', () => {
  const parsed = parseSav(createSavFixture({ compressed: true }), { includeRows: true, limit: 10 });
  assert.equal(parsed.compression, 'bytecode');
  assert.equal(parsed.rows[2].respondent_id, 1003);
  assert.equal(parsed.rows[1].email, 'r2@example.test');
});

test('SAV long variable names from type 7 subtype 13 replace short names', () => {
  const parsed = parseSav(sampleSav);
  assert.ok(parsed.variables.some(variable => variable.name === 'respondent_id'));
});

test('SAV value label records 3 and 4 attach labels to the intended variable', () => {
  const parsed = parseSav(sampleSav);
  assert.deepEqual(parsed.variables.find(variable => variable.name === 'consent').valueLabels, { 1: 'Yes', 2: 'No' });
});

test('SAV string value labels retain their raw string keys', () => {
  const parsed = parseSav(createSavFixture({ stringLabels: true }));
  assert.deepEqual(parsed.variables.find(variable => variable.name === 'email').valueLabels, { 'r1@exam': 'Sample response' });
});

test('SAV missing value rules remain in the codebook', () => {
  const parsed = parseSav(sampleSav);
  assert.deepEqual(parsed.variables.find(variable => variable.name === 'age').missingValues, [-99]);
});

test('SAV system missing values become null in preview rows', () => {
  const parsed = parseSav(sampleSav, { includeRows: true, limit: 3 });
  assert.equal(parsed.rows[1].age, null);
});

test('SAV string fields wider than one eight-byte slot are reconstructed', () => {
  const parsed = parseSav(sampleSav, { includeRows: true, limit: 1 });
  assert.equal(parsed.rows[0].email, 'r1@example.test');
});

test('SAV dictionary terminator establishes a valid data offset', () => {
  assert.ok(parseSav(sampleSav).dataOffset > 176);
});

test('SAV rejects non-SAV signatures', () => {
  assert.throws(() => parseSav(Buffer.from('not a SAV')), /SAV header|SPSS SAV/);
});

test('SAV rejects ZSAV magic rather than misreading it as FL2', () => {
  const bytes = Buffer.from(sampleSav);
  bytes.write('$FL3');
  assert.throws(() => parseSav(bytes), error => error.code === 'unsupported_sav');
});

test('SAV rejects unsupported compression flags', () => {
  const bytes = Buffer.from(sampleSav);
  bytes.writeInt32LE(2, 72);
  assert.throws(() => parseSav(bytes), error => error.code === 'unsupported_sav');
});

test('SAV rejects a truncated header', () => {
  assert.throws(() => parseSav(sampleSav.subarray(0, 100)), /shorter than 176 bytes/);
});

test('SAV rejects a missing dictionary terminator', () => {
  const bytes = Buffer.from(sampleSav.subarray(0, parseSav(sampleSav).dataOffset - 4));
  assert.throws(() => parseSav(bytes), /terminator/);
});

test('DTA 118 tagged header and codebook metadata parse', () => {
  const parsed = parseDta(sampleDta);
  assert.equal(parsed.formatVersion, 118);
  assert.equal(parsed.observationCount, 3);
  assert.equal(parsed.datasetLabel, 'Synthetic panel sample');
});

test('DTA 117 tagged header, fixed-width labels, and observations parse', () => {
  const parsed = parseDta(createDta118Fixture({ release: 117 }), { includeRows: true, limit: 3 });
  assert.equal(parsed.formatVersion, 117);
  assert.equal(parsed.observationCount, 3);
  assert.equal(parsed.variables.find(variable => variable.name === 'age').label, 'Age in years');
  assert.equal(parsed.rows[0].note, 'baseline');
});

test('DTA 118 observation rows include strings and numeric values', () => {
  const parsed = parseDta(sampleDta, { includeRows: true, limit: 5 });
  assert.equal(parsed.rows[0].note, 'baseline');
  assert.equal(parsed.rows[0].age, 34);
});

test('DTA 118 value-label maps are attached to variables', () => {
  const parsed = parseDta(sampleDta);
  assert.deepEqual(parsed.variables.find(variable => variable.name === 'consent').valueLabels, { 1: 'Yes', 2: 'No' });
});

test('DTA 118 variable labels, display formats, and storage types are retained', () => {
  const parsed = parseDta(sampleDta);
  const age = parsed.variables.find(variable => variable.name === 'age');
  assert.equal(age.type, 'int');
  assert.equal(age.label, 'Age in years');
  assert.equal(age.format, '%8.0g');
});

test('DTA 118 .a extended missing value is tagged correctly', () => {
  const parsed = parseDta(sampleDta, { includeRows: true, limit: 5 });
  assert.deepEqual(parsed.rows[1].age, { missing: true, tag: '.a' });
});

test('DTA 114 classic binary header and rows parse', () => {
  const parsed = parseDta(createDta114Fixture(), { includeRows: true, limit: 5 });
  assert.equal(parsed.formatVersion, 114);
  assert.equal(parsed.rows[0].score, 8.5);
  assert.equal(parsed.rows[2].age, 22);
});

test('DTA 115 classic release uses the same supported layout', () => {
  const parsed = parseDta(createDta114Fixture({ release: 115 }), { includeRows: true, limit: 5 });
  assert.equal(parsed.formatVersion, 115);
  assert.equal(parsed.rows.length, 3);
});

test('DTA 114 extended missing values are preserved as tagged objects', () => {
  const parsed = parseDta(createDta114Fixture(), { includeRows: true, limit: 3 });
  assert.deepEqual(parsed.rows[1].age, { missing: true, tag: '.a' });
});

for (let tagIndex = 0; tagIndex <= 26; tagIndex += 1) {
  const marker = tagIndex === 0 ? '.' : `.${String.fromCharCode(96 + tagIndex)}`;
  test(`DTA byte missing marker ${marker} decodes`, () => {
    const parsed = parseDta(createDta118Fixture({ extendedMissing: true }), { includeRows: true, limit: 27 });
    assert.deepEqual(parsed.rows[tagIndex].consent, { missing: true, tag: marker });
  });
}

for (let tagIndex = 0; tagIndex <= 26; tagIndex += 1) {
  const marker = tagIndex === 0 ? '.' : `.${String.fromCharCode(96 + tagIndex)}`;
  test(`DTA float extended missing marker ${marker} decodes`, () => {
    const raw = Buffer.alloc(4);
    raw.writeUInt32LE(0x7f000000 + tagIndex);
    assert.deepEqual(decodeExtendedMissing('float', raw), { missing: true, tag: marker });
  });
}

for (let tagIndex = 0; tagIndex <= 26; tagIndex += 1) {
  const marker = tagIndex === 0 ? '.' : `.${String.fromCharCode(96 + tagIndex)}`;
  test(`DTA double extended missing marker ${marker} decodes`, () => {
    const raw = Buffer.alloc(8);
    raw.writeBigUInt64LE(0x7fe0000000000000n + BigInt(tagIndex));
    assert.deepEqual(decodeExtendedMissing('double', raw), { missing: true, tag: marker });
  });
}

test('DTA parser refuses an unsupported 119 format', () => {
  const bytes = Buffer.from(sampleDta);
  const match = bytes.indexOf(Buffer.from('<release>118</release>'));
  bytes.write('<release>119</release>', match, 'ascii');
  assert.throws(() => parseDta(bytes), /unsupported tagged DTA header/);
});

test('DTA parser rejects truncated data rows', () => {
  assert.throws(() => parseDta(sampleDta.subarray(0, parseDta(sampleDta).dataOffset + 4), { includeRows: true, limit: 3 }), /invalid offset|truncated/i);
});

test('codebook carries the full-file SHA-256 digest and declared count', () => {
  const digest = digestBuffer(sampleSav);
  const codebook = inspectCodebook(parseSav(sampleSav), digest);
  assert.equal(codebook.sha256, digest);
  assert.equal(codebook.observationCount, 3);
});

test('codebook inspection omits all respondent rows and sample values', () => {
  const codebook = inspectCodebook(parseSav(sampleSav, { includeRows: true, limit: 3 }), digestBuffer(sampleSav));
  const encoded = JSON.stringify(codebook);
  assert.equal(encoded.includes('r1@example.test'), false);
  assert.equal(Object.hasOwn(codebook, 'rows'), false);
});

test('preview auto-redacts ID and email variables', () => {
  const parsed = parseDta(sampleDta, { includeRows: true, limit: 3 });
  const preview = previewRows(parsed, { limit: 2 });
  assert.deepEqual(preview.redactedColumns, ['id']);
  assert.equal(preview.rows[0].id, '[REDACTED]');
  assert.equal(preview.piiSafeByDefault, true);
});

test('preview redacts SAV respondent ID and contact fields', () => {
  const parsed = parseSav(sampleSav, { includeRows: true, limit: 3 });
  const preview = previewRows(parsed, { limit: 3 });
  assert.ok(preview.redactedColumns.includes('respondent_id'));
  assert.ok(preview.redactedColumns.includes('email'));
  assert.equal(preview.rows[0].email, '[REDACTED]');
});

test('preview honors additional explicit redaction names', () => {
  const parsed = parseDta(sampleDta, { includeRows: true, limit: 3 });
  const preview = previewRows(parsed, { limit: 1, redactColumns: ['note'] });
  assert.equal(preview.rows[0].note, '[REDACTED]');
});

test('preview defaults to 25 and never exceeds the requested loaded rows', () => {
  const parsed = parseDta(createDta118Fixture({ extendedMissing: true }), { includeRows: true, limit: 100 });
  const preview = previewRows(parsed);
  assert.equal(preview.requestedLimit, 25);
  assert.equal(preview.returnedRows, 25);
});

test('preview rejects a limit above 100', () => {
  const parsed = parseDta(sampleDta, { includeRows: true, limit: 3 });
  assert.throws(() => previewRows(parsed, { limit: 101 }), /1 to 100/);
});

test('preview rejects zero and non-integer limits', () => {
  const parsed = parseDta(sampleDta, { includeRows: true, limit: 3 });
  assert.throws(() => previewRows(parsed, { limit: 0 }), /1 to 100/);
  assert.throws(() => previewRows(parsed, { limit: 1.2 }), /1 to 100/);
});

test('wave diff reports identical codebooks accurately', () => {
  const left = inspectCodebook(parseDta(sampleDta), digestBuffer(sampleDta));
  const right = inspectCodebook(parseDta(sampleDta), digestBuffer(sampleDta));
  const diff = diffCodebooks(left, right);
  assert.equal(diff.identicalSchema, true);
  assert.equal(diff.unchanged, 4);
});

test('wave diff identifies a type or label change', () => {
  const left = inspectCodebook(parseDta(sampleDta), digestBuffer(sampleDta));
  const changed = structuredClone(left);
  changed.variables.find(variable => variable.name === 'age').label = 'Participant age';
  const diff = diffCodebooks(left, changed);
  assert.equal(diff.identicalSchema, false);
  assert.equal(diff.changed[0].name, 'age');
});

test('wave diff reports variable additions and removals', () => {
  const left = inspectCodebook(parseDta(sampleDta), digestBuffer(sampleDta));
  const changed = structuredClone(left);
  changed.variables = changed.variables.filter(variable => variable.name !== 'note');
  changed.variables.push({ index: 5, name: 'new_item', type: 'byte', width: 1, label: '', valueLabels: {}, missingValues: [] });
  const diff = diffCodebooks(left, changed);
  assert.deepEqual(diff.added, ['new_item']);
  assert.deepEqual(diff.removed, ['note']);
});

test('Markdown codebook export includes schema and digest but no row values', () => {
  const codebook = inspectCodebook(parseDta(sampleDta), digestBuffer(sampleDta));
  const output = exportCodebook(codebook, 'md');
  assert.match(output, /# Codebook/);
  assert.match(output, /SHA-256/);
  assert.match(output, /Age in years/);
  assert.equal(output.includes('baseline'), false);
});

test('CSV codebook export escapes spreadsheet formula prefixes', () => {
  const codebook = inspectCodebook(parseDta(sampleDta), digestBuffer(sampleDta));
  codebook.variables[0].label = '=IMPORTDATA("https://example.invalid")';
  const output = exportCodebook(codebook, 'csv');
  assert.match(output, /'=IMPORTDATA/);
});

test('CSV export rejects unsupported formats', () => {
  const codebook = inspectCodebook(parseDta(sampleDta), digestBuffer(sampleDta));
  assert.throws(() => exportCodebook(codebook, 'xlsx'), /md or csv/);
});

test('workspace path parser rejects absolute paths and traversal segments', () => {
  assert.throws(() => pathParts('/etc/passwd'), error => error.code === 'invalid_path');
  assert.throws(() => pathParts('../outside.sav'), error => error.code === 'invalid_path');
  assert.throws(() => pathParts('nested/../outside.sav'), error => error.code === 'invalid_path');
});

test('workspace root is resolved and filesystem root is refused', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-root-'));
  try {
    assert.equal(await resolveWorkspaceRoot({ root: workspace }), await realpath(workspace));
    await assert.rejects(resolveWorkspaceRoot({ root: path.parse(workspace).root }), error => error.code === 'workspace_too_broad');
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('workspace binary read succeeds for a contained regular file', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-read-'));
  try {
    await writeFile(path.join(workspace, 'fixture.sav'), sampleSav);
    const result = await readWorkspaceBuffer('fixture.sav', { root: workspace });
    assert.equal(result.size, sampleSav.length);
    assert.deepEqual(result.buffer, sampleSav);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('workspace streaming hash returns the digest for the complete file', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-hash-'));
  try {
    await writeFile(path.join(workspace, 'fixture.sav'), sampleSav);
    assert.deepEqual(await hashWorkspaceFile('fixture.sav', { root: workspace }), { sha256: digestBuffer(sampleSav), size: sampleSav.length });
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('workspace binary read rejects a missing input file', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-missing-'));
  try { await assert.rejects(readWorkspaceBuffer('missing.sav', { root: workspace }), error => error.code === 'file_not_found'); }
  finally { await rm(workspace, { recursive: true, force: true }); }
});

test('workspace reads reject a symlink that points outside the root', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-link-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'sav-dta-outside-'));
  try {
    await writeFile(path.join(outside, 'private.sav'), sampleSav);
    await symlink(path.join(outside, 'private.sav'), path.join(workspace, 'linked.sav'));
    await assert.rejects(readWorkspaceBuffer('linked.sav', { root: workspace }), error => error.code === 'symlink_blocked');
  } finally { await rm(workspace, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('workspace reads reject symlinked parent directories', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-parent-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'sav-dta-parent-out-'));
  try {
    await writeFile(path.join(outside, 'file.sav'), sampleSav);
    await symlink(outside, path.join(workspace, 'linked-dir'));
    await assert.rejects(readWorkspaceBuffer('linked-dir/file.sav', { root: workspace }), error => error.code === 'symlink_blocked');
  } finally { await rm(workspace, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('workspace write creates a new nested file without overwrite permission', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-write-'));
  try {
    const receipt = await writeWorkspaceText('exports/codebook.md', '# Safe', { root: workspace });
    assert.equal(receipt.bytes, 6);
    assert.equal(await readFile(path.join(workspace, 'exports/codebook.md'), 'utf8'), '# Safe');
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('workspace write refuses to overwrite an existing artifact by default', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-no-overwrite-'));
  try {
    await writeFile(path.join(workspace, 'out.md'), 'old');
    await assert.rejects(writeWorkspaceText('out.md', 'new', { root: workspace }), error => error.code === 'file_exists');
    assert.equal(await readFile(path.join(workspace, 'out.md'), 'utf8'), 'old');
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('workspace overwrite is explicit and replaces the artifact', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-overwrite-'));
  try {
    await writeFile(path.join(workspace, 'out.md'), 'old');
    await writeWorkspaceText('out.md', 'new', { root: workspace, overwrite: true });
    assert.equal(await readFile(path.join(workspace, 'out.md'), 'utf8'), 'new');
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('workspace write rejects symlink output targets', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-write-link-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'sav-dta-write-out-'));
  try {
    await writeFile(path.join(outside, 'target.md'), 'old');
    await symlink(path.join(outside, 'target.md'), path.join(workspace, 'out.md'));
    await assert.rejects(writeWorkspaceText('out.md', 'new', { root: workspace, overwrite: true }), error => error.code === 'symlink_blocked');
  } finally { await rm(workspace, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('workspace overwrite rejects a multiply-linked target', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-hardlink-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'sav-dta-hardlink-out-'));
  try {
    await writeFile(path.join(workspace, 'out.md'), 'shared');
    await link(path.join(workspace, 'out.md'), path.join(outside, 'linked.md'));
    await assert.rejects(writeWorkspaceText('out.md', 'replacement', { root: workspace, overwrite: true }), error => error.code === 'hardlink_blocked');
    assert.equal(await readFile(path.join(outside, 'linked.md'), 'utf8'), 'shared');
  } finally { await rm(workspace, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('dataset loader computes digest and reads only through the workspace', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-loader-'));
  try {
    await writeFile(path.join(workspace, 'wave.sav'), sampleSav);
    const result = await loadDataset('wave.sav', { workspaceRoot: workspace });
    assert.equal(result.codebook.sha256, digestBuffer(sampleSav));
    assert.equal(result.codebook.observationCount, 3);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('MCP exposes exactly four typed tools', () => {
  assert.deepEqual(TOOLS.map(tool => tool.name), [
    'inspect_dataset_codebook', 'preview_dataset_rows', 'diff_survey_waves', 'export_codebook_artifact',
  ]);
  assert.ok(TOOLS.every(tool => tool.inputSchema.additionalProperties === false));
});

test('MCP JSON-RPC initialize and tool list roundtrip', async () => {
  const dispatch = createJsonRpcHandler({ requireInitialized: true });
  const initialize = await dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  assert.equal(initialize.result.serverInfo.name, 'io.github.any1tan/sav-dta-mcp');
  await dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const listed = await dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(listed.result.tools.length, 4);
});

test('MCP stdio performs an initialized tools/list exchange', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', chunk => { text += chunk.toString(); });
  const done = serveStdio({ input, output });
  input.end([
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  ].join('\n') + '\n');
  await done;
  const replies = text.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, 2);
  assert.equal(replies[1].result.tools.length, 4);
});

test('MCP preview tool returns a bounded redacted result', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-mcp-preview-'));
  try {
    await writeFile(path.join(workspace, 'survey.sav'), sampleSav);
    const dispatch = createJsonRpcHandler({ requireInitialized: false, context: { workspaceRoot: workspace } });
    const reply = await dispatch({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'preview_dataset_rows', arguments: { inputPath: 'survey.sav', limit: 1 } } }, { stateless: true });
    assert.equal(reply.result.structuredContent.returnedRows, 1);
    assert.equal(reply.result.structuredContent.rows[0].email, '[REDACTED]');
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('MCP schema rejects preview limits above 100', async () => {
  const dispatch = createJsonRpcHandler({ requireInitialized: false });
  const reply = await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'preview_dataset_rows', arguments: { inputPath: 'x.sav', limit: 101 } } }, { stateless: true });
  assert.equal(reply.error.code, -32602);
});

test('HTTP MCP server refuses remote binding without explicit flag and token', async () => {
  await assert.rejects(startHttpServer({ host: '0.0.0.0', port: 0 }), error => error.code === 'unsafe_bind');
  await assert.rejects(startHttpServer({ host: '0.0.0.0', port: 0, allowRemote: true }), error => error.code === 'unsafe_bind');
});

test('HTTP loopback health and MCP endpoints work', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-http-'));
  const instance = await startHttpServer({ host: '127.0.0.1', port: 0, workspaceRoot: workspace });
  try {
    const health = await fetch(`${instance.ready.url}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    const tools = await fetch(`${instance.ready.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(tools.status, 200);
    assert.equal((await tools.json()).result.tools.length, 4);
  } finally {
    await new Promise((resolve, reject) => instance.server.close(error => error ? reject(error) : resolve()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test('HTTP bearer token is required when configured', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'sav-dta-http-auth-'));
  const instance = await startHttpServer({ host: '127.0.0.1', port: 0, token: 'test-token', workspaceRoot: workspace });
  try {
    const unauthorized = await fetch(`${instance.ready.url}/api/v1/tools`);
    assert.equal(unauthorized.status, 401);
    const authorized = await fetch(`${instance.ready.url}/api/v1/tools`, { headers: { authorization: 'Bearer test-token' } });
    assert.equal(authorized.status, 200);
  } finally {
    await new Promise((resolve, reject) => instance.server.close(error => error ? reject(error) : resolve()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test('CLI codebook command returns JSON for a workspace file', async () => {
  const workspace = path.join(root, '.test-workspace-cli');
  try {
    spawnSync(process.execPath, ['-e', `require('node:fs').mkdirSync(${JSON.stringify(workspace)}, {recursive:true})`]);
    const cp = spawnSync(process.execPath, ['-e', `require('node:fs').copyFileSync(${JSON.stringify(path.join(root, 'samples/sample-survey.sav'))}, ${JSON.stringify(path.join(workspace, 'survey.sav'))})`]);
    assert.equal(cp.status, 0);
    const result = spawnSync(process.execPath, [path.join(root, 'bin/sav-dta.mjs'), 'codebook', 'survey.sav', '--workspace', workspace], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).observationCount, 3);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('CLI preview defaults to redacting PII', async () => {
  const workspace = path.join(root, '.test-workspace-preview');
  try {
    spawnSync(process.execPath, ['-e', `require('node:fs').mkdirSync(${JSON.stringify(workspace)}, {recursive:true})`]);
    spawnSync(process.execPath, ['-e', `require('node:fs').copyFileSync(${JSON.stringify(path.join(root, 'samples/sample-survey.sav'))}, ${JSON.stringify(path.join(workspace, 'survey.sav'))})`]);
    const result = spawnSync(process.execPath, [path.join(root, 'bin/sav-dta.mjs'), 'preview', 'survey.sav', '--limit', '1', '--workspace', workspace], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const preview = JSON.parse(result.stdout);
    assert.equal(preview.returnedRows, 1);
    assert.equal(preview.rows[0].email, '[REDACTED]');
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('CLI export-codebook writes only under the workspace and refuses replacement', async () => {
  const workspace = path.join(root, '.test-workspace-export');
  try {
    spawnSync(process.execPath, ['-e', `require('node:fs').mkdirSync(${JSON.stringify(workspace)}, {recursive:true})`]);
    spawnSync(process.execPath, ['-e', `require('node:fs').copyFileSync(${JSON.stringify(path.join(root, 'samples/sample-survey.sav'))}, ${JSON.stringify(path.join(workspace, 'survey.sav'))})`]);
    const args = [path.join(root, 'bin/sav-dta.mjs'), 'export-codebook', 'survey.sav', '--out', 'codebook.csv', '--workspace', workspace];
    const first = spawnSync(process.execPath, args, { encoding: 'utf8' });
    const second = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 2);
    assert.match(await readFile(path.join(workspace, 'codebook.csv'), 'utf8'), /name/);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});
