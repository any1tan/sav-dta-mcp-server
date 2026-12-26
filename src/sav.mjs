import { inflateSync } from 'node:zlib';
import { UserInputError } from './workspace.mjs';

const HEADER_SIZE = 176;

class Reader {
  constructor(buffer, littleEndian, offset = 0) {
    this.buffer = buffer;
    this.little = littleEndian;
    this.offset = offset;
  }
  need(size, what = 'record') {
    if (!Number.isSafeInteger(size) || size < 0 || this.offset + size > this.buffer.length) {
      throw new UserInputError(`Truncated SAV ${what}.`, 'invalid_sav');
    }
  }
  i32() { this.need(4); const v = this.little ? this.buffer.readInt32LE(this.offset) : this.buffer.readInt32BE(this.offset); this.offset += 4; return v; }
  u32() { this.need(4); const v = this.little ? this.buffer.readUInt32LE(this.offset) : this.buffer.readUInt32BE(this.offset); this.offset += 4; return v; }
  f64() { this.need(8); const v = this.little ? this.buffer.readDoubleLE(this.offset) : this.buffer.readDoubleBE(this.offset); this.offset += 8; return v; }
  bytes(size) { this.need(size); const v = this.buffer.subarray(this.offset, this.offset + size); this.offset += size; return v; }
  align(boundary) { this.offset = Math.ceil(this.offset / boundary) * boundary; this.need(0); }
}

function decode(bytes, encoding = 'utf-8') {
  const trimmed = bytes.subarray(0, bytes.indexOf(0) < 0 ? bytes.length : bytes.indexOf(0));
  try { return new TextDecoder(encoding, { fatal: false }).decode(trimmed).trimEnd(); }
  catch { return new TextDecoder('windows-1252', { fatal: false }).decode(trimmed).trimEnd(); }
}

function chooseEndian(buffer) {
  if (buffer.length < HEADER_SIZE) throw new UserInputError('SAV header is shorter than 176 bytes.', 'invalid_sav');
  const leLayout = buffer.readInt32LE(64);
  const beLayout = buffer.readInt32BE(64);
  if (leLayout === 2 && beLayout !== 2) return true;
  if (beLayout === 2 && leLayout !== 2) return false;
  const leCases = buffer.readInt32LE(80);
  const beCases = buffer.readInt32BE(80);
  if (leCases >= -1 && leCases < 2 ** 31 && !(beCases >= -1 && beCases < 2 ** 31)) return true;
  if (beCases >= -1 && beCases < 2 ** 31 && !(leCases >= -1 && leCases < 2 ** 31)) return false;
  throw new UserInputError('Could not determine SAV byte order from its header.', 'invalid_sav');
}

function labelKey(value) {
  return typeof value === 'number' ? String(Object.is(value, -0) ? 0 : value) : String(value).trimEnd();
}

function decodeMissing(reader, variable, count, encoding) {
  const rules = [];
  const width = variable.type === 'string' ? 8 : 8;
  if (count > 0) {
    for (let i = 0; i < count; i += 1) {
      const raw = reader.bytes(width);
      rules.push(variable.type === 'string' ? decode(raw, encoding) : (reader.little ? raw.readDoubleLE(0) : raw.readDoubleBE(0)));
    }
  } else if (count === -2 || count === -3) {
    const lowRaw = reader.bytes(8);
    const highRaw = reader.bytes(8);
    const low = variable.type === 'string' ? decode(lowRaw, encoding) : (reader.little ? lowRaw.readDoubleLE(0) : lowRaw.readDoubleBE(0));
    const high = variable.type === 'string' ? decode(highRaw, encoding) : (reader.little ? highRaw.readDoubleLE(0) : highRaw.readDoubleBE(0));
    rules.push({ range: [low, high] });
    if (count === -3) {
      const raw = reader.bytes(8);
      rules.push(variable.type === 'string' ? decode(raw, encoding) : (reader.little ? raw.readDoubleLE(0) : raw.readDoubleBE(0)));
    }
  } else if (count < -3) {
    throw new UserInputError('Unsupported SAV missing-value rule count.', 'invalid_sav');
  }
  return rules;
}

function parseDictionary(buffer, littleEndian, initialEncoding) {
  const reader = new Reader(buffer, littleEndian, HEADER_SIZE);
  const variables = [];
  const pendingLabels = [];
  const valueLabels = [];
  let encoding = initialEncoding;
  let systemMissing = -Number.MAX_VALUE;
  let longCaseCount = null;
  let dataOffset = -1;
  let terminated = false;
  while (reader.offset + 4 <= buffer.length) {
    const tag = reader.i32();
    if (tag === 2) {
      const width = reader.i32();
      const hasLabel = reader.i32();
      const missingCount = reader.i32();
      const printFormat = reader.i32();
      const writeFormat = reader.i32();
      const shortName = decode(reader.bytes(8), encoding).trim();
      if (!shortName) throw new UserInputError('SAV variable has an empty name.', 'invalid_sav');
      const variable = {
        index: variables.length + 1,
        shortName,
        name: shortName,
        type: width === 0 ? 'numeric' : 'string',
        width: width === 0 ? 8 : width,
        printFormat,
        writeFormat,
        label: '',
        missingValues: [],
        valueLabels: {},
      };
      if (width < 0) throw new UserInputError('SAV variable has a negative string width.', 'invalid_sav');
      if (hasLabel) {
        const labelLength = reader.i32();
        if (labelLength < 0 || labelLength > 1_000_000) throw new UserInputError('Invalid SAV variable-label length.', 'invalid_sav');
        variable.label = decode(reader.bytes(labelLength), encoding);
        reader.align(4);
      }
      variable.missingValues = decodeMissing(reader, variable, missingCount, encoding);
      variables.push(variable);
    } else if (tag === 3) {
      const count = reader.i32();
      if (count < 0 || count > 1_000_000) throw new UserInputError('Invalid SAV value-label count.', 'invalid_sav');
      const entries = {};
      const rawEntries = [];
      for (let index = 0; index < count; index += 1) {
        const rawValue = reader.bytes(8);
        const value = littleEndian ? rawValue.readDoubleLE(0) : rawValue.readDoubleBE(0);
        const length = reader.bytes(1)[0];
        const label = decode(reader.bytes(length), encoding);
        const pad = (8 - ((1 + length) % 8)) % 8;
        reader.bytes(pad);
        entries[labelKey(value)] = label;
        rawEntries.push({ rawValue, label });
      }
      pendingLabels.push({ entries, rawEntries });
    } else if (tag === 4) {
      const count = reader.i32();
      if (count < 0 || count > variables.length) throw new UserInputError('Invalid SAV value-label variable count.', 'invalid_sav');
      const indexes = [];
      for (let index = 0; index < count; index += 1) indexes.push(reader.i32());
      const labelSet = pendingLabels.shift() || { entries: {}, rawEntries: [] };
      const entriesByVariable = {};
      for (const oneBased of indexes) {
        const variable = variables[oneBased - 1];
        if (!variable) continue;
        const entries = variable.type === 'string'
          ? Object.fromEntries(labelSet.rawEntries.map(({ rawValue, label }) => [decode(rawValue, encoding), label]))
          : labelSet.entries;
        Object.assign(variable.valueLabels, entries);
        entriesByVariable[variable.name] = entries;
      }
      valueLabels.push({ indexes, entriesByVariable });
    } else if (tag === 6) {
      const count = reader.i32();
      if (count < 0 || count > 100_000) throw new UserInputError('Invalid SAV document record count.', 'invalid_sav');
      reader.bytes(count * 80);
    } else if (tag === 7) {
      const subtype = reader.i32();
      const elementSize = reader.i32();
      const count = reader.i32();
      if (elementSize < 0 || count < 0 || elementSize * count > 256 * 1024 * 1024) {
        throw new UserInputError('Invalid or oversized SAV extension record.', 'invalid_sav');
      }
      const payload = reader.bytes(elementSize * count);
      if (subtype === 13) {
        const text = new TextDecoder(encoding, { fatal: false }).decode(payload);
        for (const mapping of text.split(/[\0\r\n]+/)) {
          const equal = mapping.indexOf('=');
          if (equal < 1) continue;
          const shortName = mapping.slice(0, equal).trim();
          const longName = mapping.slice(equal + 1).trim();
          const variable = variables.find(item => item.shortName.toLowerCase() === shortName.toLowerCase());
          if (variable && longName) variable.name = longName;
        }
      } else if (subtype === 16 && elementSize === 8 && count >= 1) {
        longCaseCount = littleEndian ? payload.readBigInt64LE(0) : payload.readBigInt64BE(0);
      } else if (subtype === 20) {
        const value = decode(payload, 'ascii').replace(/\0+$/, '').trim();
        if (value) encoding = value;
      } else if (subtype === 4 && elementSize === 8 && count >= 3) {
        systemMissing = littleEndian ? payload.readDoubleLE(0) : payload.readDoubleBE(0);
      }
    } else if (tag === 999) {
      dataOffset = reader.offset;
      terminated = true;
      break;
    } else {
      throw new UserInputError(`Unsupported SAV dictionary record type ${tag}.`, 'invalid_sav');
    }
  }
  if (!terminated) throw new UserInputError('SAV dictionary terminator (type 999) was not found.', 'invalid_sav');
  return { variables, valueLabels, dataOffset, encoding, systemMissing, longCaseCount };
}

function decodeNumeric(bytes, littleEndian, systemMissing) {
  const value = littleEndian ? bytes.readDoubleLE(0) : bytes.readDoubleBE(0);
  if (!Number.isFinite(value) || value === systemMissing) return null;
  return value;
}

function makeRowsUncompressed(buffer, dataOffset, variables, caseSlots, count, littleEndian, systemMissing, limit) {
  const rows = [];
  const stride = caseSlots * 8;
  const max = Math.min(count, limit);
  if (dataOffset + Math.min(count, max) * stride > buffer.length) {
    throw new UserInputError('SAV uncompressed observation data is truncated.', 'invalid_sav');
  }
  for (let rowIndex = 0; rowIndex < max; rowIndex += 1) {
    const rowStart = dataOffset + rowIndex * stride;
    let offset = rowStart;
    const row = {};
    for (const variable of variables) {
      if (variable.type === 'numeric') {
        row[variable.name] = decodeNumeric(buffer.subarray(offset, offset + 8), littleEndian, systemMissing);
        offset += 8;
      } else {
        const padded = Math.ceil(variable.width / 8) * 8;
        row[variable.name] = decode(buffer.subarray(offset, offset + variable.width), 'utf-8');
        offset += padded;
      }
    }
    rows.push(row);
  }
  return rows;
}

class CompressedSlots {
  constructor(buffer, offset, littleEndian) {
    this.buffer = buffer;
    this.cursor = offset;
    this.literalCursor = offset;
    this.littleEndian = littleEndian;
    this.codes = [];
    this.index = 8;
    this.ended = false;
  }
  next() {
    if (this.ended) return null;
    if (this.index >= 8) {
      if (this.cursor + 8 > this.buffer.length) throw new UserInputError('Truncated SAV compressed control block.', 'invalid_sav');
      this.codes = this.buffer.subarray(this.cursor, this.cursor + 8);
      this.index = 0;
      this.literalCursor = this.cursor + 8;
    }
    const code = this.codes[this.index++];
    if (code === 252) {
      this.ended = true;
      this.cursor = this.literalCursor;
      return null;
    }
    let raw = null;
    if (code === 253) {
      if (this.literalCursor + 8 > this.buffer.length) throw new UserInputError('Truncated SAV compressed literal.', 'invalid_sav');
      raw = this.buffer.subarray(this.literalCursor, this.literalCursor + 8);
      this.literalCursor += 8;
    }
    if (this.index >= 8) this.cursor = this.literalCursor;
    return { code, raw };
  }
}

function makeRowsCompressed(buffer, dataOffset, variables, caseSlots, count, bias, littleEndian, systemMissing, limit) {
  const slots = new CompressedSlots(buffer, dataOffset, littleEndian);
  const rows = [];
  const max = Math.min(count, limit);
  for (let rowIndex = 0; rowIndex < max; rowIndex += 1) {
    const row = {};
    for (const variable of variables) {
      if (variable.type === 'numeric') {
        const slot = slots.next();
        if (!slot) throw new UserInputError('SAV compressed data ended before the declared observation count.', 'invalid_sav');
        if (slot.code === 255) row[variable.name] = null;
        else if (slot.code === 253) row[variable.name] = decodeNumeric(slot.raw, littleEndian, systemMissing);
        else if (slot.code === 254) row[variable.name] = null;
        else if (slot.code >= 1 && slot.code <= 251) row[variable.name] = slot.code - bias;
        else throw new UserInputError(`Invalid SAV compressed bytecode ${slot.code}.`, 'invalid_sav');
      } else {
        let text = '';
        const units = Math.ceil(variable.width / 8);
        for (let part = 0; part < units; part += 1) {
          const slot = slots.next();
          if (!slot) throw new UserInputError('SAV compressed data ended before the declared observation count.', 'invalid_sav');
          if (slot.code === 253) text += decode(slot.raw, 'utf-8');
          else if (slot.code === 254) text += '        ';
          else if (slot.code === 255) text += '\0'.repeat(8);
          else throw new UserInputError('SAV string data contains a numeric bytecode.', 'invalid_sav');
        }
        row[variable.name] = text.slice(0, variable.width).replace(/\0.*$/, '').trimEnd();
      }
    }
    rows.push(row);
  }
  return rows;
}

export function parseSav(input, { limit = 0, includeRows = false } = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length < HEADER_SIZE) throw new UserInputError('SAV header is shorter than 176 bytes.', 'invalid_sav');
  if (!buffer.subarray(0, 3).equals(Buffer.from('$FL'))) throw new UserInputError('Input is not an SPSS SAV file ($FL2).', 'invalid_sav');
  const magic = buffer.subarray(0, 4).toString('ascii');
  if (magic !== '$FL2') throw new UserInputError(`Unsupported SPSS magic ${magic}; only $FL2 SAV is supported.`, 'unsupported_sav');
  const littleEndian = chooseEndian(buffer);
  const readInt32 = offset => littleEndian ? buffer.readInt32LE(offset) : buffer.readInt32BE(offset);
  const readDouble = offset => littleEndian ? buffer.readDoubleLE(offset) : buffer.readDoubleBE(offset);
  const caseSlots = readInt32(68);
  const compression = readInt32(72);
  let count = readInt32(80);
  const bias = readDouble(84);
  if (caseSlots < 0 || caseSlots > 1_000_000) throw new UserInputError('Invalid SAV case size.', 'invalid_sav');
  if (![0, 1].includes(compression)) throw new UserInputError(`Unsupported SAV compression mode ${compression}.`, 'unsupported_sav');
  const dictionary = parseDictionary(buffer, littleEndian, 'utf-8');
  if (count < 0 && dictionary.longCaseCount !== null) count = Number(dictionary.longCaseCount);
  if (count < 0) throw new UserInputError('SAV file does not contain a supported observation count.', 'invalid_sav');
  if (!Number.isSafeInteger(count)) throw new UserInputError('SAV observation count exceeds safe integer range.', 'invalid_sav');
  const expectedSlots = dictionary.variables.reduce((sum, variable) => sum + (variable.type === 'numeric' ? 1 : Math.ceil(variable.width / 8)), 0);
  if (expectedSlots > caseSlots) throw new UserInputError('SAV dictionary variables exceed the declared case width.', 'invalid_sav');
  const rowLimit = includeRows ? Math.max(0, Math.min(100, Math.trunc(limit))) : 0;
  const rows = compression === 0
    ? makeRowsUncompressed(buffer, dictionary.dataOffset, dictionary.variables, caseSlots, count, littleEndian, dictionary.systemMissing, rowLimit)
    : makeRowsCompressed(buffer, dictionary.dataOffset, dictionary.variables, caseSlots, count, bias, littleEndian, dictionary.systemMissing, rowLimit);
  return {
    format: 'sav',
    formatVersion: 2,
    byteOrder: littleEndian ? 'little-endian' : 'big-endian',
    compression: compression === 0 ? 'none' : 'bytecode',
    datasetLabel: decode(buffer.subarray(109, 173), dictionary.encoding),
    productInfo: decode(buffer.subarray(4, 64), 'windows-1252'),
    observationCount: count,
    caseSlots,
    variables: dictionary.variables,
    valueLabels: dictionary.valueLabels,
    dataOffset: dictionary.dataOffset,
    rows,
  };
}

export function inflateSavZlibData(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  try { return inflateSync(buffer); }
  catch { throw new UserInputError('Could not inflate SAV ZLIB data section.', 'invalid_sav'); }
}
