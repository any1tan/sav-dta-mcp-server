---
name: sav-dta-mcp
description: Inspect local SPSS SAV and Stata DTA survey codebooks and preview bounded, PII-redacted rows.
---

# SAV / DTA MCP

Use this package to inspect statistical survey files that already exist inside the configured local workspace.

## Tools

- `inspect_dataset_codebook`: returns the dataset format/version, full observation count, variable schema, value labels, missing-value rules, and full-file SHA-256; never returns respondent rows.
- `preview_dataset_rows`: returns at most 100 rows, 25 by default, and automatically redacts likely identifier/contact columns. Pass `redactColumns` for additional fields.
- `diff_survey_waves`: compares variable presence, types, widths, formats, labels, value labels, and missing-value rules.
- `export_codebook_artifact`: writes a PII-safe Markdown or CSV codebook inside the workspace. Existing files are preserved unless `overwrite: true` is supplied.

## Local boundary

Set `MCP_WORKSPACE_ROOT` to an absolute task-scoped directory. Tool paths must be relative to it. Absolute paths, `.`/`..` segments, symlinks, non-regular files, and accidental overwrites are blocked. Parsing and export run in the local Node.js process; dataset bytes are not sent to a hosted service by this package.

The automatic redaction is a precaution based on names and labels, not a complete de-identification review. Review the schema and requested columns before sharing any preview. This tool does not provide IRB approval or replace an institution's human-subjects privacy protocol.

## Supported formats

- SPSS `$FL2` `.sav`: uncompressed and simple bytecode-compressed observations.
- Stata `.dta`: classic 114/115 and tagged 117/118 files.

`$FL3`/ZSAV, Stata 119, StrL resolution, encrypted files, and malformed/nonstandard extensions are not supported.
