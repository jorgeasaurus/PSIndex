# PSIndex

One searchable reference for Microsoft Graph, Azure, Entra, Exchange/Teams/SharePoint, and Configuration Manager PowerShell cmdlets:

| Source | Entries | Upstream docs |
|---|---|---|
| Microsoft Graph (`Microsoft.Graph.*`, v1.0 + beta) | ~27,300 | [microsoftgraph-docs-powershell](https://github.com/MicrosoftDocs/microsoftgraph-docs-powershell) |
| Azure (`Az.*`) | ~8,800 | [azure-docs-powershell](https://github.com/MicrosoftDocs/azure-docs-powershell) |
| Microsoft Entra (`Microsoft.Entra.*`) | ~600 | [entra-powershell](https://github.com/microsoftgraph/entra-powershell) |
| Exchange, Teams, SharePoint, Skype, Whiteboard | ~3,000 | [office-docs-powershell](https://github.com/MicrosoftDocs/office-docs-powershell) (private since 2026-11-30; data frozen at its last refresh) |
| Configuration Manager (MECM) | ~1,200 | [sccm-docs-powershell-ref](https://github.com/MicrosoftDocs/sccm-docs-powershell-ref) |

It replaces five single-product sites: MgGraphIndex, AzIndex, EntraIndex, ExchIndex and MecmIndex. (Error codes are out of scope; ErrorIndex stays its own site.)

## How it works

```
pipelines/<source>/   parsers moved from the five old repos (Python, stdlib only)
        │  GitHub Actions: .github/workflows/update-data.yml (daily)
        ▼
data/<source>/        committed JSON: manifest.json, descriptions.json, modules/ or products/
        │  npm run build → scripts/build-index.ts
        ▼
public/a/<build>/idx/  columnar search shards (~245 KB gzipped for all 41k cmdlets)
public/a/<build>/data/ per-module detail, fetched only when an entry is opened
        │  astro build
        ▼
dist/                 static site, plus a /mcp function, deployed by Vercel on every push to main
```

- **Search** runs in a Web Worker. Name shards load first; description shards load after the first results render and then refine ranking. Ranking: exact → prefix → noun prefix → substring → hyphenless (`getmguser`) → typo-tolerant subsequence → description.
- **Results** are a virtualised list, so "All" (41k rows) renders as fast as a filtered list.
- **Detail** (syntax, parsed parameters, examples, Graph permissions) is lazy-loaded per module and cached.
- **URLs** carry state: `?q=mguser&s=graph&verb=Get&c=graph:Get-MgUser`.
- **Background**: an animated ASCII contour field on `<canvas>` (`src/app/ascii.ts`), tinted by the selected source and rippling from the search box as you type. ~30 fps, pauses in hidden tabs, static under `prefers-reduced-motion`.

## MCP

Agents can query this index over the [Model Context Protocol](https://modelcontextprotocol.io) Streamable HTTP transport at `https://psindex.vercel.app/mcp`. The endpoint is stateless and read-only, and it does not require authentication. `search_cmdlets` returns names, modules, short descriptions, and page URLs; `get_cmdlet` returns the syntax, parameters, and the rest of an entry; `list_modules` lists modules.

Each client spells the config differently (the site's info panel gives the same setups):

- **Cursor**, `~/.cursor/mcp.json` or `.cursor/mcp.json` (top-level key `mcpServers`, no `type`):

  ```json
  { "mcpServers": { "psindex": { "url": "https://psindex.vercel.app/mcp" } } }
  ```

- **VS Code**, `.mcp.json` at the workspace root, or `~/.copilot/mcp-config.json` for every workspace (top-level key `mcpServers`, `type` `http`). `.vscode/mcp.json` with a `servers` key is the deprecated Local harness format, which the Copilot harness does not read:

  ```json
  { "mcpServers": { "psindex": { "type": "http", "url": "https://psindex.vercel.app/mcp" } } }
  ```

- **Claude Code**, `.mcp.json` in the project (top-level key `mcpServers`, `type` `http`; an entry without `type` is read as stdio), or `claude mcp add --transport http psindex https://psindex.vercel.app/mcp`:

  ```json
  { "mcpServers": { "psindex": { "type": "http", "url": "https://psindex.vercel.app/mcp" } } }
  ```

- **Claude Desktop and claude.ai** take a remote server as a custom connector (Customize → Connectors → Add custom connector, with the URL above and no sign-in). `claude_desktop_config.json` holds local servers only.

## Develop

Needs Node >= 22.6: the index script runs TypeScript with `--experimental-strip-types`, and `.npmrc` sets `engine-strict`, so `npm install` refuses an older Node.

```bash
npm install
npm run dev        # builds the index, then starts Astro on http://localhost:4321
npm run build      # index, then the site. On Vercel this also bundles /mcp
npm run preview    # serves the built site and /mcp together on http://localhost:4321 (run build first)
npm run typecheck  # tsc (run after build or index, which generates src/sources.generated.json)
npm run test:e2e   # browser checks against the built site (needs Playwright + Chromium)
npm run test:mcp   # HTTP checks for /mcp against the built server
npm run test:pipelines  # unit tests for the docs parsers (Python 3, standard library only)
npm run test:clean-text # the index build's text cleaning (literal escapes, Windows and UNC paths)
npm run verify     # the gate CI runs: build, typecheck, playwright install, browser checks, MCP checks, pipeline and text-cleaning tests
```

`npm run verify` runs `playwright install --with-deps chromium`, which downloads Chromium and installs its system libraries with the OS package manager (apt, through sudo on a developer machine). Where those libraries are already present, run `npm run build && npm run typecheck && npm run test:e2e && npm run test:mcp && npm run test:pipelines && npm run test:clean-text` instead.

## Refresh data locally

`pipelines/refresh.sh <source>` clones that source's upstream docs (configured in `pipelines/<source>/source.env`) into a temp directory and rewrites `data/<source>/`:

```bash
bash pipelines/refresh.sh mecm
python3 scripts/check-shrink.py mecm   # refuses a refresh that lost more than 10% of its entries
```

`.github/workflows/update-data.yml` runs the same script daily for every source, or on demand from the Actions tab (input `sources`: `all`, or ids separated by commas or spaces, e.g. `graph,mecm` or `graph mecm`). A new source needs `pipelines/<id>/` (a `parse_docs.py` and a `source.env`), its `data/<id>/`, and an entry in `SOURCES` in `scripts/build-index.ts`; the build fails if those three disagree.

A source whose `source.env` has a `FROZEN=` line has no reachable upstream: the workflow skips it under `all`, naming it fails the plan, `refresh.sh` refuses it, and its committed `data/<id>/` stays as is. Exchange is frozen because `MicrosoftDocs/office-docs-powershell` stopped being public after 2026-11-30; delete the `FROZEN=` line when a public source exists.

A parser that finds no cmdlets fails the run. A source's version is the one found this run, else the last committed one (with a warning), else the run fails (`pipelines/common.py` `source_version`).

## Deploy

Import the repo in Vercel (framework preset: Astro; build command `npm run build`). `@astrojs/vercel` publishes the static site and the `/mcp` function. `vercel.json` sets cache headers for the data files.
