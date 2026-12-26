import { createHash } from 'node:crypto';
import { parseSav } from './sav.mjs';
import { parseDta } from './dta.mjs';
import { diffCodebooks, exportCodebook, inspectCodebook, previewRows } from './codebook.mjs';
import { readWorkspaceBuffer, writeWorkspaceText, UserInputError } from './workspace.mjs';

export function parseDataset(buffer, options = {}) {
  const source = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (source.subarray(0, 4).toString('ascii') === '$FL2') return parseSav(source, options);
  if (source.subarray(0, 11).toString('ascii') === '<stata_dta>' || [114, 115].includes(source[0])) return parseDta(source, options);
  throw new UserInputError('Unsupported file signature; expected SPSS $FL2 or Stata .dta 114/115/117/118.', 'unsupported_format');
}

function fileDigest(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export async function loadDataset(inputPath, context = {}, { rows = false, limit = 25 } = {}) {
  const options = { root: context.workspaceRoot, cliMode: context.cliMode === true, maxBytes: context.maxBytes };
  const source = await readWorkspaceBuffer(inputPath, options);
  const parsed = parseDataset(source.buffer, { includeRows: rows, limit });
  const digest = fileDigest(source.buffer);
  const codebook = inspectCodebook(parsed, digest);
  codebook.sourcePath = source.relativePath;
  return { parsed, codebook, file: { size: source.size, sha256: digest } };
}

export async function runDatasetTool(name, args, context = {}) {
  if (name === 'inspect_dataset_codebook') {
    const { codebook, file } = await loadDataset(args.inputPath, context);
    return { ...codebook, fileSizeBytes: file.size };
  }
  if (name === 'preview_dataset_rows') {
    const limit = args.limit === undefined ? 25 : args.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new UserInputError('Preview limit must be an integer from 1 to 100.', 'invalid_limit');
    const { parsed, codebook } = await loadDataset(args.inputPath, context, { rows: true, limit });
    return { sourcePath: codebook.sourcePath, ...previewRows(parsed, { limit, redactColumns: args.redactColumns || [] }) };
  }
  if (name === 'diff_survey_waves') {
    const [left, right] = await Promise.all([
      loadDataset(args.leftPath, context),
      loadDataset(args.rightPath, context),
    ]);
    left.codebook.sha256 = left.file.sha256;
    right.codebook.sha256 = right.file.sha256;
    return diffCodebooks(left.codebook, right.codebook);
  }
  if (name === 'export_codebook_artifact') {
    const { codebook } = await loadDataset(args.inputPath, context);
    const format = args.format || (args.outputPath.toLowerCase().endsWith('.csv') ? 'csv' : 'md');
    const content = exportCodebook(codebook, format);
    const receipt = await writeWorkspaceText(args.outputPath, content, {
      root: context.workspaceRoot,
      cliMode: context.cliMode === true,
      overwrite: args.overwrite === true,
    });
    return { format, ...receipt };
  }
  throw new UserInputError(`Unknown dataset tool ${String(name)}.`, 'unknown_tool');
}
