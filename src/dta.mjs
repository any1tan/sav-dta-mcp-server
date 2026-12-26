import { UserInputError } from './workspace.mjs';

function decode(bytes, encoding = 'utf-8') {
  const end = bytes.indexOf(0);
  const trimmed = bytes.subarray(0, end < 0 ? bytes.length : end);
  try { return new TextDecoder(encoding, { fatal: false }).decode(trimmed).trimEnd(); }
  catch { return new TextDecoder('windows-1252', { fatal: false }).decode(trimmed).trimEnd(); }
}

class Reader {
  constructor(buffer, littleEndian, offset = 0) {
    this.buffer = buffer;
    this.little = littleEndian;
    this.offset = offset;
  }
  need(size, what = 'section') {
    if (!Number.isSafeInteger(size) || size < 0 || this.offset + size > this.buffer.length) {
      throw new UserInputError(`Truncated DTA ${what}.`, 'invalid_dta');
    }
  }
  bytes(size) { this.need(size); const value = this.buffer.subarray(this.offset, this.offset + size); this.offset += size; return value; }
  u8() { return this.bytes(1)[0]; }
  i8() { const value = this.bytes(1)[0]; return value > 127 ? value - 256 : value; }
  u16() { const at = this.offset; this.need(2); this.offset += 2; return this.little ? this.buffer.readUInt16LE(at) : this.buffer.readUInt16BE(at); }
  i16() { const at = this.offset; this.need(2); this.offset += 2; return this.little ? this.buffer.readInt16LE(at) : this.buffer.readInt16BE(at); }
  u32() { const at = this.offset; this.need(4); this.offset += 4; return this.little ? this.buffer.readUInt32LE(at) : this.buffer.readUInt32BE(at); }
  i32() { const at = this.offset; this.need(4); this.offset += 4; return this.little ? this.buffer.readInt32LE(at) : this.buffer.readInt32BE(at); }
  u64() { const at = this.offset; this.need(8); this.offset += 8; return this.little ? this.buffer.readBigUInt64LE(at) : this.buffer.readBigUInt64BE(at); }
  i64() { const at = this.offset; this.need(8); this.offset += 8; return this.little ? this.buffer.readBigInt64LE(at) : this.buffer.readBigInt64BE(at); }
  f32() { const at = this.offset; this.need(4); this.offset += 4; return this.little ? this.buffer.readFloatLE(at) : this.buffer.readFloatBE(at); }
  f64() { const at = this.offset; this.need(8); this.offset += 8; return this.little ? this.buffer.readDoubleLE(at) : this.buffer.readDoubleBE(at); }
  seek(offset) { if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.buffer.length) throw new UserInputError('DTA offset is outside the file.', 'invalid_dta'); this.offset = offset; }
}

const TYPE_CODES = new Map([
  [251, { name: 'byte', kind: 'byte', width: 1 }],
  [252, { name: 'int', kind: 'int', width: 2 }],
  [253, { name: 'long', kind: 'long', width: 4 }],
  [254, { name: 'float', kind: 'float', width: 4 }],
  [255, { name: 'double', kind: 'double', width: 8 }],
  [65530, { name: 'byte', kind: 'byte', width: 1 }],
  [65529, { name: 'int', kind: 'int', width: 2 }],
  [65528, { name: 'long', kind: 'long', width: 4 }],
  [65527, { name: 'float', kind: 'float', width: 4 }],
  [65526, { name: 'double', kind: 'double', width: 8 }],
]);

function typeInfo(code, legacy = false) {
  if (legacy && code >= 251 && code <= 255) return TYPE_CODES.get(code);
  if (code >= 1 && code <= 2045) return { name: `str${code}`, kind: 'string', width: code };
  const info = TYPE_CODES.get(code);
  if (!info) throw new UserInputError(`Unsupported DTA variable type code ${code}.`, 'unsupported_dta');
  return info;
}

function missingFromBits(kind, raw, littleEndian) {
  let tagIndex = -1;
  if (kind === 'float') {
    const bits = littleEndian ? raw.readUInt32LE(0) : raw.readUInt32BE(0);
    if (bits >= 0x7f000000 && bits <= 0x7f00001a) tagIndex = bits - 0x7f000000;
  } else if (kind === 'double') {
    const bits = littleEndian ? raw.readBigUInt64LE(0) : raw.readBigUInt64BE(0);
    const base = 0x7fe0000000000000n;
    if (bits >= base && bits <= base + 26n) tagIndex = Number(bits - base);
  }
  if (tagIndex < 0) return undefined;
  return { missing: true, tag: tagIndex === 0 ? '.' : `.${String.fromCharCode(96 + tagIndex)}` };
}

export function decodeExtendedMissing(kind, raw, { littleEndian = true } = {}) {
  if (!['float', 'double'].includes(kind)) throw new UserInputError('Extended bit-pattern missings apply only to float or double values.', 'invalid_dta');
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (bytes.length !== (kind === 'float' ? 4 : 8)) throw new UserInputError('Missing-value bit pattern has the wrong width.', 'invalid_dta');
  return missingFromBits(kind, bytes, littleEndian) ?? null;
}

function readValue(reader, variable, release, encoding) {
  const { kind, width } = variable;
  if (kind === 'string') return decode(reader.bytes(width), encoding);
  const raw = reader.bytes(width);
  if (kind === 'byte') {
    const value = raw.readInt8(0);
    if (value >= 101 && value <= 127) return { missing: true, tag: value === 101 ? '.' : `.${String.fromCharCode(96 + value - 101)}` };
    return value;
  }
  if (kind === 'int') {
    const value = reader.little ? raw.readInt16LE(0) : raw.readInt16BE(0);
    if (value >= 32741 && value <= 32767) return { missing: true, tag: value === 32741 ? '.' : `.${String.fromCharCode(96 + value - 32741)}` };
    return value;
  }
  if (kind === 'long') {
    const value = reader.little ? raw.readInt32LE(0) : raw.readInt32BE(0);
    if (value >= 2147483621 && value <= 2147483647) return { missing: true, tag: value === 2147483621 ? '.' : `.${String.fromCharCode(96 + value - 2147483621)}` };
    return value;
  }
  const missing = missingFromBits(kind, raw, reader.little);
  if (missing) return missing;
  if (kind === 'float') return reader.little ? raw.readFloatLE(0) : raw.readFloatBE(0);
  if (kind === 'double') return reader.little ? raw.readDoubleLE(0) : raw.readDoubleBE(0);
  throw new UserInputError('Unsupported DTA data type.', 'unsupported_dta');
}

function readRows(buffer, dataOffset, variables, observationCount, littleEndian, release, encoding, limit) {
  const stride = variables.reduce((sum, variable) => sum + variable.width, 0);
  const count = Math.min(observationCount, Math.max(0, Math.trunc(limit)));
  if (dataOffset + count * stride > buffer.length) throw new UserInputError('DTA observation data is truncated.', 'invalid_dta');
  const reader = new Reader(buffer, littleEndian, dataOffset);
  const rows = [];
  for (let rowIndex = 0; rowIndex < count; rowIndex += 1) {
    const row = {};
    for (const variable of variables) row[variable.name] = readValue(reader, variable, release, encoding);
    rows.push(row);
  }
  return { rows, rowBytes: stride };
}

function parseModernLabels(buffer, offset, littleEndian, release, encoding) {
  const labels = {};
  if (!offset || offset >= buffer.length) return labels;
  const reader = new Reader(buffer, littleEndian, offset);
  const nameWidth = release >= 118 ? 129 : 33;
  while (reader.offset + 5 <= buffer.length && buffer.subarray(reader.offset, reader.offset + 5).toString('ascii') !== '</val') {
    const opening = reader.bytes(5).toString('ascii');
    if (opening !== '<lbl>') throw new UserInputError('Invalid DTA value-label table marker.', 'invalid_dta');
    reader.u32(); // record byte length (Stata readers use the subfields below)
    const name = decode(reader.bytes(nameWidth), encoding);
    reader.bytes(3); // alignment padding
    const count = reader.u32();
    const textLength = reader.u32();
    if (count > 1_000_000 || textLength > 128 * 1024 * 1024) throw new UserInputError('DTA value-label table exceeds safety limits.', 'invalid_dta');
    const offsets = Array.from({ length: count }, () => reader.i32());
    const values = Array.from({ length: count }, () => reader.i32());
    const text = reader.bytes(textLength);
    const entries = {};
    const ordered = offsets.map((start, index) => ({ start, value: values[index] })).sort((a, b) => a.start - b.start);
    ordered.forEach((item, index) => {
      const end = index + 1 < ordered.length ? ordered[index + 1].start : textLength;
      if (item.start < 0 || end < item.start || end > textLength) throw new UserInputError('Invalid DTA value-label text offsets.', 'invalid_dta');
      entries[String(item.value)] = decode(text.subarray(item.start, end), encoding);
    });
    labels[name] = entries;
    reader.bytes(6); // </lbl>
  }
  return labels;
}

function readFixedStrings(buffer, start, count, width, encoding) {
  const end = start + count * width;
  if (start < 0 || end > buffer.length) throw new UserInputError('DTA variable metadata is truncated.', 'invalid_dta');
  const values = [];
  for (let index = 0; index < count; index += 1) values.push(decode(buffer.subarray(start + index * width, start + (index + 1) * width), encoding));
  return values;
}

function parseModern(buffer, limit) {
  const releaseMatch = /^<stata_dta><header><release>(117|118)<\/release><byteorder>(LSF|MSF)<\/byteorder><K>/.exec(buffer.subarray(0, 128).toString('ascii'));
  if (!releaseMatch) throw new UserInputError('Malformed or unsupported tagged DTA header.', 'invalid_dta');
  const release = Number(releaseMatch[1]);
  const littleEndian = releaseMatch[2] === 'LSF';
  const encoding = release >= 118 ? 'utf-8' : 'windows-1252';
  const reader = new Reader(buffer, littleEndian, Buffer.byteLength('<stata_dta><header><release>' + releaseMatch[1] + '</release><byteorder>' + releaseMatch[2] + '</byteorder><K>'));
  const variableCount = reader.u16();
  if (buffer.subarray(reader.offset, reader.offset + 7).toString('ascii') !== '</K><N>') throw new UserInputError('Malformed DTA K/N header.', 'invalid_dta');
  reader.offset += 7;
  const observationCountBig = release >= 118 ? reader.u64() : BigInt(reader.u32());
  if (observationCountBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new UserInputError('DTA observation count exceeds JavaScript safe integer range.', 'invalid_dta');
  const observationCount = Number(observationCountBig);
  if (buffer.subarray(reader.offset, reader.offset + 11).toString('ascii') !== '</N><label>') throw new UserInputError('Malformed DTA dataset-label header.', 'invalid_dta');
  reader.offset += 11;
  const labelLength = release >= 118 ? reader.u16() : reader.u8();
  const datasetLabel = decode(reader.bytes(labelLength), encoding);
  if (buffer.subarray(reader.offset, reader.offset + 19).toString('ascii') !== '</label><timestamp>') throw new UserInputError('Malformed DTA timestamp header.', 'invalid_dta');
  reader.offset += 19;
  const timestampLength = reader.i8();
  const timestamp = decode(reader.bytes(timestampLength), encoding);
  const headerTail = '</timestamp></header><map>';
  if (buffer.subarray(reader.offset, reader.offset + headerTail.length).toString('ascii') !== headerTail) throw new UserInputError('Malformed DTA map header.', 'invalid_dta');
  reader.offset += headerTail.length;
  const map = Array.from({ length: 14 }, () => reader.i64());
  const positions = map.map(value => Number(value));
  if (positions.some(value => !Number.isSafeInteger(value) || value < 0 || value > buffer.length)) throw new UserInputError('DTA map contains an invalid offset.', 'invalid_dta');
  const typesStart = positions[2] + 16;
  if (buffer.subarray(positions[2], positions[2] + 16).toString('ascii') !== '<variable_types>') throw new UserInputError('DTA variable_types marker is missing.', 'invalid_dta');
  const typeReader = new Reader(buffer, littleEndian, typesStart);
  const variableTypes = Array.from({ length: variableCount }, () => typeInfo(typeReader.u16()));
  const nameWidth = release >= 118 ? 129 : 33;
  const formatWidth = release >= 118 ? 57 : 49;
  const labelNameWidth = release >= 118 ? 129 : 33;
  const variableNames = readFixedStrings(buffer, positions[3] + 10, variableCount, nameWidth, encoding);
  const formats = readFixedStrings(buffer, positions[5] + 9, variableCount, formatWidth, encoding);
  const labelNames = readFixedStrings(buffer, positions[6] + 19, variableCount, labelNameWidth, encoding);
  const variableLabelsStart = release >= 118
    ? positions[7] + 17
    : positions[6] + 19 + variableCount * 33 + 20 + 17;
  const variableLabelWidth = release >= 118 ? 321 : 81;
  const variableLabels = readFixedStrings(buffer, variableLabelsStart, variableCount, variableLabelWidth, encoding);
  const dataOffset = positions[9] + 6;
  if (buffer.subarray(positions[9], positions[9] + 6).toString('ascii') !== '<data>') throw new UserInputError('DTA data section marker is missing.', 'invalid_dta');
  const variables = variableTypes.map((type, index) => ({
    index: index + 1,
    name: variableNames[index],
    type: type.name,
    kind: type.kind,
    width: type.width,
    format: formats[index],
    valueLabelName: labelNames[index] || null,
    label: variableLabels[index] || '',
    missingValues: type.kind === 'string' ? [] : ['.', '.a-.z'],
    valueLabels: {},
  }));
  const valueLabels = parseModernLabels(buffer, positions[11] + 14, littleEndian, release, encoding);
  for (const variable of variables) variable.valueLabels = valueLabels[variable.valueLabelName] || {};
  const parsedRows = readRows(buffer, dataOffset, variables, observationCount, littleEndian, release, encoding, limit);
  return {
    format: 'dta',
    formatVersion: release,
    byteOrder: littleEndian ? 'little-endian' : 'big-endian',
    datasetLabel,
    timestamp,
    observationCount,
    variables,
    valueLabels,
    dataOffset,
    rows: parsedRows.rows,
  };
}

function parseClassicLabels(buffer, offset, littleEndian, encoding) {
  const labels = {};
  const reader = new Reader(buffer, littleEndian, offset);
  const nameWidth = 33;
  while (reader.offset + 4 + nameWidth + 11 <= buffer.length) {
    const recordLength = reader.u32();
    if (!recordLength) break;
    const name = decode(reader.bytes(nameWidth), encoding);
    reader.bytes(3);
    const count = reader.u32();
    const textLength = reader.u32();
    if (count > 1_000_000 || textLength > 128 * 1024 * 1024) throw new UserInputError('Classic DTA value-label table exceeds safety limits.', 'invalid_dta');
    const offsets = Array.from({ length: count }, () => reader.i32());
    const values = Array.from({ length: count }, () => reader.i32());
    const text = reader.bytes(textLength);
    const entries = {};
    const ordered = offsets.map((start, index) => ({ start, value: values[index] })).sort((a, b) => a.start - b.start);
    ordered.forEach((item, index) => {
      const end = index + 1 < ordered.length ? ordered[index + 1].start : textLength;
      if (item.start < 0 || end < item.start || end > textLength) throw new UserInputError('Invalid classic DTA label offsets.', 'invalid_dta');
      entries[String(item.value)] = decode(text.subarray(item.start, end), encoding);
    });
    labels[name] = entries;
  }
  return labels;
}

function parseClassic(buffer, limit) {
  const release = buffer[0];
  if (![114, 115].includes(release)) throw new UserInputError(`Unsupported classic DTA release ${release}; expected 114 or 115.`, 'unsupported_dta');
  const byteOrderCode = buffer[1];
  if (![1, 2].includes(byteOrderCode)) throw new UserInputError('Invalid classic DTA byte-order code.', 'invalid_dta');
  const littleEndian = byteOrderCode === 2;
  const encoding = 'windows-1252';
  const reader = new Reader(buffer, littleEndian, 2);
  const fileType = reader.u8();
  if (fileType !== 1) throw new UserInputError('Unsupported classic DTA file type.', 'unsupported_dta');
  reader.u8();
  const variableCount = reader.u16();
  const observationCount = reader.u32();
  const datasetLabel = decode(reader.bytes(81), encoding);
  const timestamp = decode(reader.bytes(18), encoding);
  const rawTypes = Array.from({ length: variableCount }, () => reader.u8());
  const variableTypes = rawTypes.map(code => typeInfo(code, true));
  const nameWidth = 33;
  const variableNames = Array.from({ length: variableCount }, () => decode(reader.bytes(nameWidth), encoding));
  reader.bytes((variableCount + 1) * 2); // sort list
  const formats = Array.from({ length: variableCount }, () => decode(reader.bytes(49), encoding));
  const labelNames = Array.from({ length: variableCount }, () => decode(reader.bytes(33), encoding));
  const variableLabels = Array.from({ length: variableCount }, () => decode(reader.bytes(81), encoding));
  while (reader.offset + 5 <= buffer.length) {
    const dataType = reader.u8();
    const length = reader.i32();
    if (dataType === 0) break;
    if (length < 0 || length > buffer.length - reader.offset) throw new UserInputError('Invalid classic DTA expansion field.', 'invalid_dta');
    reader.bytes(length);
  }
  const dataOffset = reader.offset;
  const variables = variableTypes.map((type, index) => ({
    index: index + 1,
    name: variableNames[index],
    type: type.name,
    kind: type.kind,
    width: type.width,
    format: formats[index],
    valueLabelName: labelNames[index] || null,
    label: variableLabels[index] || '',
    missingValues: type.kind === 'string' ? [] : ['.', '.a-.z'],
    valueLabels: {},
  }));
  const parsedRows = readRows(buffer, dataOffset, variables, observationCount, littleEndian, release, encoding, limit);
  const valueLabels = parseClassicLabels(buffer, dataOffset + observationCount * parsedRows.rowBytes, littleEndian, encoding);
  for (const variable of variables) variable.valueLabels = valueLabels[variable.valueLabelName] || {};
  return {
    format: 'dta',
    formatVersion: release,
    byteOrder: littleEndian ? 'little-endian' : 'big-endian',
    datasetLabel,
    timestamp,
    observationCount,
    variables,
    valueLabels,
    dataOffset,
    rows: parsedRows.rows,
  };
}

export function parseDta(input, { limit = 0, includeRows = false } = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length < 20) throw new UserInputError('DTA file is too short.', 'invalid_dta');
  const rowLimit = includeRows ? Math.max(0, Math.min(100, Math.trunc(limit))) : 0;
  return buffer.subarray(0, 11).toString('ascii') === '<stata_dta>'
    ? parseModern(buffer, rowLimit)
    : parseClassic(buffer, rowLimit);
}
