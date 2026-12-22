# Changelog

## 0.2.0 - 2026-12-22

### Changed
- Call-edge linking scanned every changed symbol's lines once per other symbol with a freshly compiled regex (N² regex builds). It now collects each symbol's called identifiers in one pass and looks names up in a set (names with `$` or spaces keep the regex path). Import linking uses a per-file node index and a pair set instead of rescanning the edge list, and the upstream BFS uses integer ids. On a real 4.2 MB, 957-symbol, 27,326-edge diff: 4.53 s -> 0.38 s; the graph JSON is byte-identical on three real diffs, and a 400-case randomized test checks the edges against the old pairwise scan.
- Toolchain: Vite 5 -> 8, Vitest 2 -> 5, @vitejs/plugin-react 4 -> 6, esbuild 0.24 -> 0.28. `npm audit`: 6 findings (3 critical) -> 0. Client JS 233.4 -> 225.9 kB, CSS 24.1 -> 22.3 kB. Node.js 22.12+ is now required (CI uses Node 24).

### Fixed
- SVG and PNG export wrote symbol names and file paths into the SVG unescaped. A hunk header such as `impl<T> Display for Wrapper<T>` or a path containing `&` produced invalid XML: the SVG would not open and PNG export silently did nothing. Text is now XML-escaped.
- The range picker always showed "Working Tree" after loading from the CLI, even when `diffcanvas HEAD~3..HEAD` or `--demo` was served. It now shows the range (or demo) the server actually loaded.

## 0.1.0

- Initial release: unified diff parser, symbol impact graph, spatial canvas, tour mode, local CLI server.
