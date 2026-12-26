import { constants } from 'node:fs';
import { constants as bufferConstants } from 'node:buffer';
import { createHash, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export class UserInputError extends Error {
  constructor(message, code = 'invalid_input') {
    super(message);
    this.name = 'UserInputError';
    this.code = code;
  }
}

export function pathParts(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) {
    throw new UserInputError('Path must be a non-empty workspace-relative path.', 'invalid_path');
  }
  if (relativePath.includes('\0') || path.isAbsolute(relativePath) || /^[a-zA-Z]:[\\/]/.test(relativePath)) {
    throw new UserInputError('Absolute paths and null bytes are not allowed.', 'invalid_path');
  }
  const parts = relativePath.split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.some(part => part === '.' || part === '..')) {
    throw new UserInputError('Path traversal and dot segments are not allowed.', 'invalid_path');
  }
  return parts;
}

export async function resolveWorkspaceRoot({ root, cliMode = false } = {}) {
  const configured = root || process.env.MCP_WORKSPACE_ROOT || (cliMode ? process.cwd() : '');
  if (!configured || !path.isAbsolute(configured)) {
    throw new UserInputError('Set MCP_WORKSPACE_ROOT or pass --workspace with an absolute directory.', 'workspace_not_configured');
  }
  let resolved;
  try {
    resolved = await realpath(configured);
  } catch {
    throw new UserInputError('Workspace root does not exist or is unreadable.', 'workspace_invalid');
  }
  if (resolved === path.parse(resolved).root) {
    throw new UserInputError('Refusing to use a filesystem root as the workspace.', 'workspace_too_broad');
  }
  if (!(await stat(resolved)).isDirectory()) {
    throw new UserInputError('Workspace root must be a directory.', 'workspace_invalid');
  }
  return resolved;
}

function resolveInside(root, parts) {
  const target = path.resolve(root, ...parts);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new UserInputError('Resolved path escapes the workspace.', 'invalid_path');
  }
  return target;
}

function assertInsideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  if (candidate !== root && (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) {
    throw new UserInputError('Resolved path escapes the workspace root.', 'invalid_path');
  }
}

async function checkPathComponents(root, parts, { allowMissingTail = false } = {}) {
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new UserInputError('Symlinks are not allowed in workspace paths.', 'symlink_blocked');
      if (index < parts.length - 1 && !info.isDirectory()) {
        throw new UserInputError('A parent path component is not a directory.', 'invalid_path');
      }
    } catch (error) {
      if (error instanceof UserInputError) throw error;
      if (error?.code === 'ENOENT' && allowMissingTail) return false;
      if (error?.code === 'ENOENT') throw new UserInputError('Input file was not found in the workspace.', 'file_not_found');
      throw error;
    }
  }
  return true;
}

export async function readWorkspaceBuffer(relativePath, options = {}) {
  const parts = pathParts(relativePath);
  const root = await resolveWorkspaceRoot(options);
  const lexicalTarget = resolveInside(root, parts);
  await checkPathComponents(root, parts);
  const canonicalParent = await realpath(path.dirname(lexicalTarget));
  assertInsideRoot(root, canonicalParent);
  const target = path.join(canonicalParent, path.basename(lexicalTarget));
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    const resolved = await realpath(target);
    const latest = await stat(resolved);
    assertInsideRoot(root, resolved);
    if (!opened.isFile() || resolved !== target || opened.dev !== latest.dev || opened.ino !== latest.ino) {
      throw new UserInputError('Input must be a regular non-symlink file inside the workspace.', 'invalid_path');
    }
    const configuredMax = Number(process.env.SAV_DTA_MAX_INPUT_BYTES || 2 * 1024 * 1024 * 1024);
    const maxBytes = options.maxBytes ?? (Number.isSafeInteger(configuredMax) && configuredMax > 0 ? configuredMax : 2 * 1024 * 1024 * 1024);
    if (opened.size > maxBytes) throw new UserInputError('Input file exceeds the configured size limit.', 'file_too_large');
    if (opened.size > bufferConstants.MAX_LENGTH) throw new UserInputError('Input file is too large for a Node.js buffer.', 'file_too_large');
    const buffer = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < opened.size) {
      const result = await handle.read(buffer, offset, opened.size - offset, offset);
      if (!result.bytesRead) throw new UserInputError('Input changed or ended while being read.', 'read_failed');
      offset += result.bytesRead;
    }
    return { relativePath: parts.join('/'), size: offset, buffer };
  } finally {
    await handle.close();
  }
}

export async function hashWorkspaceFile(relativePath, options = {}) {
  const parts = pathParts(relativePath);
  const root = await resolveWorkspaceRoot(options);
  const lexicalTarget = resolveInside(root, parts);
  await checkPathComponents(root, parts);
  const canonicalParent = await realpath(path.dirname(lexicalTarget));
  assertInsideRoot(root, canonicalParent);
  const target = path.join(canonicalParent, path.basename(lexicalTarget));
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    const resolved = await realpath(target);
    assertInsideRoot(root, resolved);
    if (!before.isFile() || resolved !== target) throw new UserInputError('Input must be a regular non-symlink file inside the workspace.', 'invalid_path');
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let size = 0;
    while (size < before.size) {
      const result = await handle.read(chunk, 0, Math.min(chunk.length, before.size - size), size);
      if (!result.bytesRead) throw new UserInputError('Input changed or ended while its digest was being computed.', 'read_failed');
      size += result.bytesRead;
      hash.update(chunk.subarray(0, result.bytesRead));
    }
    const after = await handle.stat();
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || size !== after.size) {
      throw new UserInputError('Input changed while its digest was being computed.', 'read_failed');
    }
    return { sha256: hash.digest('hex'), size };
  } finally {
    await handle.close();
  }
}

export async function writeWorkspaceBuffer(relativePath, value, options = {}) {
  if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    throw new UserInputError('Output content must be bytes.', 'invalid_output');
  }
  const bytes = Buffer.from(value);
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
  if (bytes.length > maxBytes) throw new UserInputError('Output exceeds the configured size limit.', 'file_too_large');
  const parts = pathParts(relativePath);
  const root = await resolveWorkspaceRoot(options);
  const lexicalTarget = resolveInside(root, parts);
  let current = root;
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = path.join(current, parts[index]);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new UserInputError('Refusing to write through a symlink directory.', 'symlink_blocked');
      if (!info.isDirectory()) throw new UserInputError('A parent path component is not a directory.', 'invalid_path');
    } catch (error) {
      if (error instanceof UserInputError) throw error;
      if (error?.code !== 'ENOENT') throw error;
      await mkdir(current, { mode: 0o755 });
    }
  }
  const canonicalParent = await realpath(path.dirname(lexicalTarget));
  assertInsideRoot(root, canonicalParent);
  const target = path.join(canonicalParent, path.basename(lexicalTarget));
  let existing = null;
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) throw new UserInputError('Refusing to write to a symlink.', 'symlink_blocked');
    if (!info.isFile()) throw new UserInputError('Output path exists and is not a regular file.', 'invalid_path');
    if (!options.overwrite) throw new UserInputError('Output already exists; pass --overwrite to replace it.', 'file_exists');
    if (info.nlink > 1) throw new UserInputError('Refusing to overwrite a multiply-linked file.', 'hardlink_blocked');
    existing = info;
  } catch (error) {
    if (error instanceof UserInputError) throw error;
    if (error?.code !== 'ENOENT') throw error;
  }
  const flags = constants.O_WRONLY | constants.O_NOFOLLOW |
    (existing ? 0 : constants.O_CREAT | constants.O_EXCL);
  let handle;
  try {
    handle = await open(target, flags, 0o644);
  } catch (error) {
    if (error?.code === 'EEXIST') throw new UserInputError('Output already exists; pass --overwrite to replace it.', 'file_exists');
    throw error;
  }
  try {
    const info = await handle.stat();
    const resolved = await realpath(path.dirname(target));
    assertInsideRoot(root, resolved);
    const targetRealpath = await realpath(target);
    assertInsideRoot(root, targetRealpath);
    if (!info.isFile() || resolved !== canonicalParent || targetRealpath !== target ||
      (existing && (existing.dev !== info.dev || existing.ino !== info.ino))) {
      throw new UserInputError('Output is not a regular file inside the workspace.', 'invalid_path');
    }
    if (existing) await handle.truncate(0);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.write(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesWritten) throw new UserInputError('Could not complete output write.', 'write_failed');
      offset += result.bytesWritten;
    }
  } finally {
    await handle.close();
  }
  return { relativePath: parts.join('/'), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export async function writeWorkspaceText(relativePath, text, options = {}) {
  if (typeof text !== 'string') throw new UserInputError('Output content must be text.', 'invalid_output');
  return writeWorkspaceBuffer(relativePath, Buffer.from(text, 'utf8'), options);
}

export function bearerTokenMatches(expected, authorization) {
  if (!expected) return true;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(authorization.slice(7));
  const known = Buffer.from(expected);
  return supplied.length === known.length && timingSafeEqual(supplied, known);
}
