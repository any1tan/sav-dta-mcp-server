function i32(value) { const b = Buffer.alloc(4); b.writeInt32LE(value); return b; }
function u32(value) { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; }
function u16(value) { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b; }
function f64(value) { const b = Buffer.alloc(8); b.writeDoubleLE(value); return b; }
function fixed(value, width, encoding = 'utf8') {
  const source = Buffer.from(String(value), encoding);
  if (source.length > width) throw new Error(`Fixture field exceeds ${width} bytes: ${value}`);
  return Buffer.concat([source, Buffer.alloc(width - source.length)]);
}
function align(bytes, boundary) {
  const padding = (boundary - (bytes.length % boundary)) % boundary;
  return Buffer.concat([bytes, Buffer.alloc(padding)]);
}

function savVar({ type = 0, name, label = '', missing = [] }) {
  const parts = [i32(2), i32(type), i32(label ? 1 : 0), i32(missing.length), i32(5), i32(5), fixed(name, 8)];
  if (label) parts.push(i32(Buffer.byteLength(label)), align(Buffer.from(label), 4));
  for (const item of missing) parts.push(f64(item));
  return Buffer.concat(parts);
}

function savValueLabels(entries, indexes, { stringValues = false } = {}) {
  const items = Object.entries(entries);
  const values = [i32(3), i32(items.length)];
  for (const [rawValue, label] of items) {
    const labelBytes = Buffer.from(label);
    const value = stringValues ? fixed(rawValue, 8) : Buffer.alloc(8);
    if (!stringValues) value.writeDoubleLE(Number(rawValue));
    values.push(value, Buffer.from([labelBytes.length]), labelBytes);
    const padding = (8 - ((1 + labelBytes.length) % 8)) % 8;
    values.push(Buffer.alloc(padding));
  }
  values.push(i32(4), i32(indexes.length), ...indexes.map(i32));
  return Buffer.concat(values);
}

function savLongNames(entries) {
  const payload = Buffer.from(Object.entries(entries).map(([shortName, longName]) => `${shortName}=${longName}`).join('\0') + '\0');
  return Buffer.concat([i32(7), i32(13), i32(1), i32(payload.length), payload]);
}

function savDataRows(rows, compressed) {
  if (!compressed) {
    return Buffer.concat(rows.flatMap(row => [f64(row.id), f64(row.consent), f64(row.age ?? -Number.MAX_VALUE), fixed(row.email, 24)]));
  }
  const slots = [];
  for (const row of rows) {
    slots.push({ numeric: row.id }, { numeric: row.consent }, { numeric: row.age },
      { string: fixed(row.email, 24).subarray(0, 8) },
      { string: fixed(row.email, 24).subarray(8, 16) },
      { string: fixed(row.email, 24).subarray(16, 24) });
  }
  const blocks = [];
  for (let start = 0; start < slots.length; start += 8) {
    const group = slots.slice(start, start + 8);
    const codes = Buffer.alloc(8);
    const literals = [];
    group.forEach((slot, index) => {
      if (slot.string) {
        const raw = slot.string;
        if (raw.every(byte => byte === 32 || byte === 0)) codes[index] = 254;
        else { codes[index] = 253; literals.push(raw); }
      } else if (slot.numeric === null || slot.numeric === undefined) codes[index] = 255;
      else {
        const code = Number(slot.numeric) + 100;
        if (Number.isInteger(code) && code >= 1 && code <= 251) codes[index] = code;
        else { codes[index] = 253; literals.push(f64(Number(slot.numeric))); }
      }
    });
    blocks.push(codes, ...literals);
  }
  return Buffer.concat([...blocks, Buffer.from([252])]);
}

export function createSavFixture({ compressed = false, stringLabels = false } = {}) {
  const cases = [
    { id: 1001, consent: 1, age: 34, email: 'r1@example.test' },
    { id: 1002, consent: 2, age: null, email: 'r2@example.test' },
    { id: 1003, consent: 1, age: 52, email: 'r3@example.test' },
  ];
  const header = Buffer.alloc(176);
  header.write('$FL2', 0, 'ascii');
  fixed('@(#) SPSS DATA FILE Synthetic fixture', 60, 'latin1').copy(header, 4);
  header.writeInt32LE(2, 64);
  header.writeInt32LE(6, 68);
  header.writeInt32LE(compressed ? 1 : 0, 72);
  header.writeInt32LE(0, 76);
  header.writeInt32LE(cases.length, 80);
  header.writeDoubleLE(100, 84);
  fixed('26 DEC 26', 9).copy(header, 92);
  fixed('12:00:00', 8).copy(header, 101);
  fixed('Synthetic panel sample', 64).copy(header, 109);
  const dictionary = Buffer.concat([
    savVar({ type: 0, name: 'RESPID', label: 'Respondent ID' }),
    savVar({ type: 0, name: 'CONSENT', label: 'Consent response' }),
    savVar({ type: 0, name: 'AGE', label: 'Age in years', missing: [-99] }),
    savVar({ type: 24, name: 'EMAIL', label: 'Email address' }),
    savValueLabels({ 1: 'Yes', 2: 'No' }, [2]),
    ...(stringLabels ? [savValueLabels({ 'r1@exam': 'Sample response' }, [4], { stringValues: true })] : []),
    savLongNames({ RESPID: 'respondent_id', CONSENT: 'consent', AGE: 'age', EMAIL: 'email' }),
    i32(999),
  ]);
  return Buffer.concat([header, dictionary, savDataRows(cases, compressed)]);
}

function modernValueLabels(name, entries, nameWidth = 129) {
  const values = Object.entries(entries);
  const labels = values.map(([, label]) => Buffer.from(`${label}\0`));
  let offset = 0;
  const offsets = labels.map(label => { const start = offset; offset += label.length; return start; });
  const text = Buffer.concat(labels);
  const record = Buffer.concat([
    Buffer.from('<lbl>'), u32(0), fixed(name, nameWidth), Buffer.alloc(3), u32(values.length), u32(text.length),
    ...offsets.map(i32), ...values.map(([value]) => i32(Number(value))), text, Buffer.from('</lbl>'),
  ]);
  record.writeUInt32LE(record.length - 9, 5);
  return Buffer.concat([Buffer.from('<value_labels>'), record, Buffer.from('</value_labels>')]);
}

function dtaDataValue(type, value) {
  const info = type === 'byte' ? 1 : type === 'int' ? 2 : type === 'long' || type === 'float' ? 4 : type === 'double' ? 8 : Number(type.slice(3));
  if (type.startsWith('str')) return fixed(value ?? '', info);
  if (type === 'byte') { const b = Buffer.alloc(1); b.writeInt8(Number(value)); return b; }
  if (type === 'int') { const b = Buffer.alloc(2); b.writeInt16LE(Number(value)); return b; }
  if (type === 'long') { const b = Buffer.alloc(4); b.writeInt32LE(Number(value)); return b; }
  if (type === 'float') { const b = Buffer.alloc(4); b.writeFloatLE(Number(value)); return b; }
  const b = Buffer.alloc(8); b.writeDoubleLE(Number(value)); return b;
}

export function createDta118Fixture({ extendedMissing = false, release = 118 } = {}) {
  if (![117, 118].includes(release)) throw new Error('Tagged DTA fixture release must be 117 or 118.');
  const variables = [
    { name: 'id', type: 'byte', format: '%8.0g', valueLabel: '', label: 'Case identifier' },
    { name: 'consent', type: 'byte', format: '%8.0g', valueLabel: 'yesno', label: 'Consent response' },
    { name: 'age', type: 'int', format: '%8.0g', valueLabel: '', label: 'Age in years' },
    { name: 'note', type: 'str20', format: '%20s', valueLabel: '', label: 'Optional note' },
  ];
  const types = { byte: 65530, int: 65529, long: 65528, float: 65527, double: 65526 };
  const rows = extendedMissing
    ? Array.from({ length: 27 }, (_, index) => ({ id: index + 1, consent: 101 + index, age: 18 + index, note: `row-${index + 1}` }))
    : [
      { id: 1, consent: 1, age: 34, note: 'baseline' },
      { id: 2, consent: 2, age: 32742, note: 'follow up' },
      { id: 3, consent: 1, age: 52, note: '' },
    ];
  const nameWidth = release >= 118 ? 129 : 33;
  const formatWidth = release >= 118 ? 57 : 49;
  const labelWidth = release >= 118 ? 321 : 81;
  const labelNameWidth = release >= 118 ? 129 : 33;
  const header = Buffer.concat([
    Buffer.from(`<stata_dta><header><release>${release}</release><byteorder>LSF</byteorder><K>`),
    u16(variables.length), Buffer.from('</K><N>'),
    (() => { const b = Buffer.alloc(release >= 118 ? 8 : 4); if (release >= 118) b.writeBigUInt64LE(BigInt(rows.length)); else b.writeUInt32LE(rows.length); return b; })(),
    Buffer.from('</N><label>'), release >= 118 ? u16(Buffer.byteLength('Synthetic panel sample')) : Buffer.from([Buffer.byteLength('Synthetic panel sample')]), Buffer.from('Synthetic panel sample'),
    Buffer.from('</label><timestamp>'), Buffer.from([Buffer.byteLength('26 Dec 2026 12:00')]), Buffer.from('26 Dec 2026 12:00'),
    Buffer.from('</timestamp></header><map>'),
  ]);
  const mapPlaceholder = Buffer.alloc(14 * 8);
  const sections = [
    Buffer.concat([Buffer.from('<variable_types>'), ...variables.map(variable => u16(variable.type.startsWith('str') ? Number(variable.type.slice(3)) : types[variable.type])), Buffer.from('</variable_types>')]),
    Buffer.concat([Buffer.from('<varnames>'), ...variables.map(variable => fixed(variable.name, nameWidth)), Buffer.from('</varnames>')]),
    Buffer.concat([Buffer.from('<sortlist>'), Buffer.alloc((variables.length + 1) * 2), Buffer.from('</sortlist>')]),
    Buffer.concat([Buffer.from('<formats>'), ...variables.map(variable => fixed(variable.format, formatWidth)), Buffer.from('</formats>')]),
    Buffer.concat([Buffer.from('<value_label_names>'), ...variables.map(variable => fixed(variable.valueLabel, labelNameWidth)), Buffer.from('</value_label_names>')]),
    Buffer.concat([Buffer.from('<variable_labels>'), ...variables.map(variable => fixed(variable.label, labelWidth)), Buffer.from('</variable_labels>')]),
    Buffer.from('<characteristics></characteristics>'),
    Buffer.concat([Buffer.from('<data>'), ...rows.flatMap(row => variables.map(variable => dtaDataValue(variable.type, row[variable.name]))), Buffer.from('</data>')]),
    Buffer.from('<strls></strls>'),
    modernValueLabels('yesno', { 1: 'Yes', 2: 'No' }, labelNameWidth),
  ];
  const base = header.length;
  let cursor = base + mapPlaceholder.length + Buffer.byteLength('</map>');
  const offsets = [0, base - Buffer.byteLength('<map>'), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  sections.forEach((section, index) => {
    offsets[index + 2] = cursor;
    cursor += section.length;
  });
  if (release === 117) offsets[7] = 0;
  offsets[12] = cursor;
  offsets[13] = cursor + Buffer.byteLength('</stata_dta>\n');
  const mapBytes = Buffer.alloc(14 * 8);
  offsets.forEach((offset, index) => mapBytes.writeBigInt64LE(BigInt(offset), index * 8));
  return Buffer.concat([header, mapBytes, Buffer.from('</map>'), ...sections, Buffer.from('</stata_dta>\n')]);
}

export function createDta114Fixture({ release = 114 } = {}) {
  const variables = [
    { name: 'age', type: 'int', code: 252, format: '%8.0g', valueLabel: '', label: 'Age in years' },
    { name: 'score', type: 'double', code: 255, format: '%10.2f', valueLabel: '', label: 'Survey score' },
  ];
  const rows = [{ age: 20, score: 8.5 }, { age: 32742, score: 9.5 }, { age: 22, score: 10 }];
  const head = Buffer.concat([
    Buffer.from([release, 2, 1, 0]), u16(variables.length), u32(rows.length),
    fixed('Synthetic classic sample', 81, 'latin1'), fixed('26 Dec 2026 12:00', 18, 'latin1'),
    Buffer.from(variables.map(variable => variable.code)),
    ...variables.map(variable => fixed(variable.name, 33, 'latin1')),
    Buffer.alloc((variables.length + 1) * 2),
    ...variables.map(variable => fixed(variable.format, 49, 'latin1')),
    ...variables.map(variable => fixed(variable.valueLabel, 33, 'latin1')),
    ...variables.map(variable => fixed(variable.label, 81, 'latin1')),
    Buffer.from([0]), i32(0),
  ]);
  const data = rows.flatMap(row => variables.map(variable => dtaDataValue(variable.type, row[variable.name])));
  return Buffer.concat([head, ...data]);
}
