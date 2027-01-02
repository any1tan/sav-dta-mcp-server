# `@any1tan/sav-dta-mcp`

Zero-runtime-dependency Node.js tools for local SPSS `.sav` and Stata `.dta` survey files. Inspect a codebook without returning respondent rows, preview a small redacted sample, compare survey waves, or export the codebook as Markdown/CSV.

**Local by design:** files are read only inside `MCP_WORKSPACE_ROOT` (or the CLI's `--workspace`). The package does not upload datasets or make network calls. The HTTP MCP mode binds to loopback by default.

## Open-Core (MIT Free) vs. StatClean Studio Pro (`$19` One-Time Instant ZIP)

| Edition & Capability | Open-Core MIT (This Repo — `$0`) | [StatClean Studio Pro (`$19` One-Time ZIP)](https://ko-fi.com/s/d88c70e02a) |
| --- | --- | --- |
| Local SPSS `.sav` (`$FL2`) & Stata `.dta` (`114–118`) codebook inspector, redacted 100-row sample preview & wave schema diff (`CLI` + `stdio` MCP) | Included (`MIT`) | Included (`MIT`) |
| Full SPSS `$FL2`/`$FL3` (`.zsav`), Stata `114–119` (`<stata_dta>` `<strls>`, `%td` dates, `.a`..`.z` missings) & Apache Parquet (`PAR1`) Offline HTML5 Viewer + formula-safe UTF-8-BOM Excel `.CSV`/`.JSONL` exporter + Chrome/Firefox MV3 | — | **Included in Instant `.ZIP`** |
| Checkout & Terms | Free (`git clone`) | **[1-Click `$19` Instant Download](https://ko-fi.com/s/d88c70e02a)** (Card, Apple Pay & PayPal · No Subscription) |

> **Direct `$19` Instant Checkout:** **[Download StatClean Studio Pro (`$19` One-Time `.ZIP`)](https://ko-fi.com/s/d88c70e02a)** — Offline SPSS `.sav`/`.zsav`, Stata `.dta` `114–119` & Parquet HTML5 Studio + Chrome/Firefox MV3 + CLI · All bundles: **[ko-fi.com/1tanany/shop](https://ko-fi.com/1tanany/shop)**

## Supported formats

| Format | Supported | Notes |
| --- | --- | --- |
| SPSS `.sav` `$FL2` | Yes | Uncompressed and bytecode-compressed observations; type 2 dictionary records, type 3/4 value labels, type 7 long variable names, type 999 termination |
| Stata `.dta` 114 / 115 | Yes | Classic binary headers, fixed-width types, labels, and extended missing values |
| Stata `.dta` 117 / 118 | Yes | XML-tagged sections, labels, UTF-8 strings, and extended numeric missings |
| SPSS `$FL3` / ZSAV | No | ZLIB-wrapped ZSAV section layout is outside this package's SAV target |
| Stata `.dta` 119 / StrL | No | Not currently implemented |

The codebook tool reports the declared observation count and hashes the complete file. It never returns respondent observations. The preview tool returns no more than 100 rows (25 by default) and redacts likely identifier/contact fields based on variable names and labels. You can add explicit `redactColumns`. Heuristic redaction is a useful guardrail, not a complete privacy review.

## Install and run

Node.js 22 or newer is required. There are no runtime npm dependencies.

```sh
npm test

mkdir -p ./survey-workspace
cp samples/sample-survey.sav ./survey-workspace/
cp samples/sample-panel.dta ./survey-workspace/

node bin/sav-dta.mjs codebook sample-survey.sav --workspace ./survey-workspace
node bin/sav-dta.mjs preview sample-survey.sav --limit 10 --redact age --workspace ./survey-workspace
node bin/sav-dta.mjs diff sample-survey.sav sample-panel.dta --workspace ./survey-workspace
node bin/sav-dta.mjs export-codebook sample-survey.sav --out sample-codebook.md --workspace ./survey-workspace
```

The CLI prints JSON. Export paths must be relative to the workspace. Existing output files are preserved; pass `--overwrite` to replace one deliberately.

## MCP server

The standalone `sav-dta-mcp` command speaks MCP over stdio by default. Set the workspace before starting it:

```sh
export MCP_WORKSPACE_ROOT="/absolute/path/to/survey-workspace"
node /absolute/path/to/package/bin/sav-dta-mcp.mjs
```

### Claude Desktop

```json
{
  "mcpServers": {
    "sav-dta": {
      "command": "node",
      "args": ["/absolute/path/to/package/bin/sav-dta-mcp.mjs", "--workspace", "/absolute/path/to/survey-workspace"]
    }
  }
}
```

### Claude Code

Add this to the project's `.mcp.json`:

```json
{
  "mcpServers": {
    "sav-dta": {
      "command": "node",
      "args": ["/absolute/path/to/package/bin/sav-dta-mcp.mjs", "--workspace", "/absolute/path/to/survey-workspace"]
    }
  }
}
```

### Cursor

Add the same `sav-dta` entry to Cursor's MCP configuration. If using an npm registry install, configure `npx -y @any1tan/sav-dta-mcp` as the command and keep the workspace as an explicit argument or environment variable.

### MCP tools

| Tool | Purpose |
| --- | --- |
| `inspect_dataset_codebook` | Variable schema, types, labels, value-label maps, missing rules, declared observation count, and full-file SHA-256 |
| `preview_dataset_rows` | Bounded preview with automatic and explicit redaction |
| `diff_survey_waves` | Added/removed/changed variables and label/missing-rule differences between two waves |
| `export_codebook_artifact` | Write a schema-only Markdown or CSV artifact inside the workspace |

To run the optional HTTP MCP service, use `node bin/sav-dta.mjs serve --workspace /absolute/workspace`. It binds to `127.0.0.1` on an ephemeral port by default. A non-loopback bind is refused unless both `--allow-remote` and a non-empty `--token` are supplied. Keep tokens out of command history where possible; set `ANY1TAN_API_TOKEN` instead.

## Workspace security

- The workspace root must be an existing, non-root absolute directory.
- Input and output paths are relative to that root. Absolute paths, `.`/`..` segments, null bytes, symlinks, and non-regular files are rejected.
- Writes use exclusive creation by default. Existing outputs require `--overwrite` or MCP `overwrite: true`.
- Read and export operations run locally. The code has no network client and the package declares no runtime dependencies.

The binary reader currently loads the source file into a Node.js `Buffer` for parsing. The default per-file input limit is 2 GiB; set `SAV_DTA_MAX_INPUT_BYTES` to a positive byte count to choose another limit, up to Node's buffer-size limit. For larger tables, use StatTableDesk for interactive desktop browsing and export.

## Choose the right workflow

| Your task | Use this package | Use StatTableDesk for macOS |
| --- | --- | --- |
| Automate codebook checks in a local research workspace | Yes: CLI or MCP tools | |
| Compare wave schemas or create a PII-safe codebook artifact | Yes: `diff` / `export-codebook` | |
| Browse full multi-gigabyte tables interactively on a Mac | | StatTableDesk's offline desktop workflow |
| Export large tables to CSV, XLSX, or Parquet from a macOS desktop workflow | | StatTableDesk |

[Download StatTableDesk from the US Mac App Store](https://apps.apple.com/us/app/stattabledesk/id6841832475?mt=12). The App Store listing offers a free download with an optional one-time Pro unlock in the app; no price is stated here.

## Development

```sh
npm test
npm pack --pack-destination ./dist
```

Synthetic fixtures are generated in `src/fixtures.mjs`. The test suite uses Node's built-in test runner and does not read the internal acceptance receipt, so a source clone can run the same tests without internal receipt files.

## License

MIT. Binary fixtures contain synthetic, non-personal test data.
