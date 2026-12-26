import { createHash } from 'node:crypto';
import { UserInputError } from './workspace.mjs';
import { parseSav } from './sav.mjs';
import { parseDta } from './dta.mjs';

const DEFAULT_SENSITIVE_NAME = /(?:^|[_\W])(id|pid|sid|email|e-mail|phone|mobile|telephone|name|first_name|last_name|address|street|ssn|social_security|dob|birth|postcode|postal|zip|contact|respondent|participant|subject)(?:$|[_\W])/i;
const DEFAULT_SENSITIVE_LABEL = /e-?mail|phone|mobile|telephone|full name|first name|last name|street address|social security|date of birth|respondent name|participant name|contact information/i;

export function parseDatasetBuffer(buffer, options = {}) {
  const input = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (input.subarray(0, 4).toString('ascii') === '$FL2') {
    return parseSav(input, options);
  }
  if (input.subarray(0, 11).toString('ascii') === '<stata_dta>' || [114, 115].includes(input[0])) {
    return parseDta(input, options);
  }
  throw new UserInputError('Unsupported file signature; expected SPSS $FL2 or Stata .dta 114/115/117/118.', 'unsupported_format');
}

export function inspectCodebook(dataset, digest) {
  if (!dataset || !Array.isArray(dataset.variables)) throw new UserInputError('Parsed dataset is missing its variable dictionary.', 'invalid_dataset');
  const hash = typeof digest === 'string' ? digest : digest?.sha256;
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) throw new UserInputError('A full-file SHA-256 digest is required.', 'invalid_digest');
  return {
    format: dataset.format,
    formatVersion: dataset.formatVersion,
    byteOrder: dataset.byteOrder,
    compression: dataset.compression || undefined,
    datasetLabel: dataset.datasetLabel || '',
    observationCount: dataset.observationCount,
    variableCount: dataset.variables.length,
    sha256: hash.toLowerCase(),
    variables: dataset.variables.map(variable => ({
      index: variable.index,
      name: variable.name,
      type: variable.type,
      width: variable.width,
      format: variable.format || variable.printFormat || null,
      label: variable.label || '',
      valueLabelName: variable.valueLabelName || null,
      valueLabels: variable.valueLabels || {},
      missingValues: variable.missingValues || [],
      piiSensitive: DEFAULT_SENSITIVE_NAME.test(variable.name) || DEFAULT_SENSITIVE_LABEL.test(variable.label || ''),
    })),
  };
}

function normalizeLimit(limit) {
  const value = limit === undefined ? 25 : Number(limit);
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new UserInputError('Preview --limit must be an integer from 1 to 100.', 'invalid_limit');
  }
  return value;
}

export function previewRows(dataset, { limit, redactColumns = [] } = {}) {
  const rowLimit = normalizeLimit(limit);
  if (!Array.isArray(dataset?.rows)) throw new UserInputError('Rows were not loaded for preview.', 'invalid_dataset');
  const explicit = Array.isArray(redactColumns)
    ? redactColumns.map(value => String(value).trim().toLowerCase()).filter(Boolean)
    : String(redactColumns || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  const redacted = new Set();
  for (const variable of dataset.variables) {
    const name = variable.name.toLowerCase();
    if (DEFAULT_SENSITIVE_NAME.test(variable.name) || DEFAULT_SENSITIVE_LABEL.test(variable.label || '') || explicit.some(item => name === item || name.includes(item))) {
      redacted.add(variable.name);
    }
  }
  const rows = dataset.rows.slice(0, rowLimit).map(source => {
    const row = {};
    for (const variable of dataset.variables) row[variable.name] = redacted.has(variable.name) ? '[REDACTED]' : (source[variable.name] ?? null);
    return row;
  });
  return {
    format: dataset.format,
    observationCount: dataset.observationCount,
    returnedRows: rows.length,
    requestedLimit: rowLimit,
    truncated: rows.length < dataset.observationCount,
    piiSafeByDefault: true,
    redactedColumns: [...redacted],
    rows,
  };
}

function canonical(value) {
  if (value === undefined) return null;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  if (Array.isArray(value)) return value.map(canonical);
  return value;
}

function variableSignature(variable) {
  return JSON.stringify(canonical({
    type: variable.type,
    width: variable.width,
    label: variable.label || '',
    format: variable.format || variable.printFormat || null,
    valueLabelName: variable.valueLabelName || null,
    valueLabels: variable.valueLabels || {},
    missingValues: variable.missingValues || [],
  }));
}

export function diffCodebooks(left, right) {
  if (!Array.isArray(left?.variables) || !Array.isArray(right?.variables)) throw new UserInputError('Both wave codebooks must contain variable dictionaries.', 'invalid_dataset');
  const leftByName = new Map(left.variables.map(variable => [variable.name, variable]));
  const rightByName = new Map(right.variables.map(variable => [variable.name, variable]));
  const added = right.variables.filter(variable => !leftByName.has(variable.name)).map(variable => variable.name);
  const removed = left.variables.filter(variable => !rightByName.has(variable.name)).map(variable => variable.name);
  const changed = [];
  for (const variable of left.variables) {
    const other = rightByName.get(variable.name);
    if (other && variableSignature(variable) !== variableSignature(other)) {
      changed.push({ name: variable.name, before: variableSignature(variable), after: variableSignature(other) });
    }
  }
  return {
    left: { format: left.format, formatVersion: left.formatVersion, observationCount: left.observationCount, sha256: left.sha256 || null },
    right: { format: right.format, formatVersion: right.formatVersion, observationCount: right.observationCount, sha256: right.sha256 || null },
    unchanged: left.variables.filter(variable => rightByName.has(variable.name) && !changed.some(item => item.name === variable.name)).length,
    added,
    removed,
    changed,
    identicalSchema: added.length === 0 && removed.length === 0 && changed.length === 0,
  };
}

function csvCell(value) {
  let text = value == null ? '' : (typeof value === 'string' ? value : JSON.stringify(value));
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

function markdownCell(value) {
  return String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/g, '<br>');
}

export function exportCodebook(codebook, format = 'md') {
  if (!codebook || !Array.isArray(codebook.variables)) throw new UserInputError('Codebook has no variable list.', 'invalid_dataset');
  if (format === 'csv') {
    const columns = ['index', 'name', 'type', 'width', 'format', 'label', 'value_label_name', 'value_labels_json', 'missing_values_json', 'pii_sensitive'];
    const lines = [columns.map(csvCell).join(',')];
    for (const variable of codebook.variables) {
      lines.push([
        variable.index, variable.name, variable.type, variable.width, variable.format,
        variable.label, variable.valueLabelName, variable.valueLabels, variable.missingValues, variable.piiSensitive,
      ].map(csvCell).join(','));
    }
    return `${lines.join('\n')}\n`;
  }
  if (format !== 'md') throw new UserInputError('Codebook format must be md or csv.', 'invalid_output');
  const lines = [
    `# Codebook: ${markdownCell(codebook.datasetLabel || 'Untitled dataset')}`,
    '',
    `- Format: ${codebook.format} ${codebook.formatVersion}`,
    `- Observations: ${codebook.observationCount}`,
    `- Variables: ${codebook.variableCount}`,
    `- SHA-256: \`${codebook.sha256}\``,
    '',
    '| # | Variable | Type | Width | Label | Value labels | Missing rules | PII default |',
    '| ---: | --- | --- | ---: | --- | --- | --- | --- |',
  ];
  for (const variable of codebook.variables) {
    lines.push(`| ${variable.index} | ${markdownCell(variable.name)} | ${markdownCell(variable.type)} | ${variable.width} | ${markdownCell(variable.label)} | ${markdownCell(JSON.stringify(variable.valueLabels))} | ${markdownCell(JSON.stringify(variable.missingValues))} | ${variable.piiSensitive ? 'redacted' : 'visible'} |`);
  }
  return `${lines.join('\n')}\n`;
}

export function digestBuffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
