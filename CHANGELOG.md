# Changelog

## 0.3.1 - 2027-01-02

### Fixed
- Schema drift said nothing about breaking changes in many real OpenAPI documents: request bodies and responses behind a `$ref` to shared components, every media type but the first, a request body that becomes required, and webhooks. All are compared now.
- JSON Schema: changes were missed in maps (`additionalProperties`), tuples (`prefixItems`), `patternProperties`, objects that may be null (`anyOf` with `null`) and the objects of a union.
- JSON examples: only the first item of a list was read. All items count now, and a field that some items lack is optional.
- CLI: with the git setting `diff.relative` every file outside the current folder was missing from the map, and with `diff.submodule=log` submodule changes were.
- CLI: branch names with `#`, `+`, `'`, `%` or letters beyond ASCII (`feat/#12-login`, `기능`) were refused as "not a git range".

## 0.3.0 - 2026-12-24

### Fixed
- A clean working tree, an unknown range, or a folder without git showed the sample diff (or the last commit, labelled as the working tree). The CLI now says what is the case, and the range picker goes back if a range fails.
- A request for `//`, which any website could trigger, crashed the CLI. A taken port or a missing browser opener did too. Unknown options were ignored.
- Only one symbol per hunk was found, so a new file with ten functions counted as one symbol. Every changed line now belongs to exactly one symbol, and each symbol has its own added, modified or deleted state.
- A file with staged and unstaged changes appeared twice with the same ids.
- File names with spaces, non-ASCII letters or ` b/` were wrong or had a tab at the end. The mail signature of `git format-patch` counted as a removed line. `diff -u` files were not read. Git settings such as `diff.noprefix` broke the parser.
- Words in comments and strings, and two functions of the same name, counted as calls. Imports were linked by last name only (`./util` to any `util.ts`); imports over several lines were missed.
- The branch count missed `&&` and `||` with spaces around them and counted optional types. `latest.ts` counted as a test. A changed function body could count as a changed signature.
- Schema drift: unreadable input was reported as "BACKWARD COMPATIBLE". One-line and nested TypeScript types, list items, unions, `nullable`, named enums, endpoints and parameters were not compared. For GraphQL output types a new field was called breaking and a field that becomes nullable was not.
- The generated adapter treated nested fields as top-level ones, wrote `""` into required numbers, and could give `NaN` or `[object Object]`.
- "Compatibility score" showed a risk (100 is worst). It is now called risk score.
- Split view set removed and added lines side by side in the wrong order. Exports cut off cards with negative positions. Escape did not close the command palette.
- The sample diffs had wrong hunk headers.

### Added
- `--json`, `--help`, `--version`; YAML input for OpenAPI; layout and view commands in the command palette.

### Changed
- New dependency `yaml` (page JS 226 kB to 341 kB, 108 kB compressed). The built CLI needs Node 20 or newer.

## 0.2.0 - 2026-12-22

### Changed
- Call-edge linking scanned every changed symbol's lines once per other symbol with a freshly compiled regex (N² regex builds). It now collects each symbol's called identifiers in one pass and looks names up in a set (names with `$` or spaces keep the regex path). Import linking uses a per-file node index and a pair set instead of rescanning the edge list, and the upstream BFS uses integer ids. On a real 4.2 MB, 957-symbol, 27,326-edge diff: 4.53 s -> 0.38 s; the graph JSON is byte-identical on three real diffs, and a 400-case randomized test checks the edges against the old pairwise scan.
- Toolchain: Vite 5 -> 8, Vitest 2 -> 5, @vitejs/plugin-react 4 -> 6, esbuild 0.24 -> 0.28. `npm audit`: 6 findings (3 critical) -> 0. Client JS 233.4 -> 225.9 kB, CSS 24.1 -> 22.3 kB. Node.js 22.12+ is now required (CI uses Node 24).

### Fixed
- SVG and PNG export wrote symbol names and file paths into the SVG unescaped. A hunk header such as `impl<T> Display for Wrapper<T>` or a path containing `&` produced invalid XML: the SVG would not open and PNG export silently did nothing. Text is now XML-escaped.
- The range picker always showed "Working Tree" after loading from the CLI, even when `diffcanvas HEAD~3..HEAD` or `--demo` was served. It now shows the range (or demo) the server actually loaded.

## 0.1.0

- Initial release: unified diff parser, symbol impact graph, spatial canvas, tour mode, local CLI server.
