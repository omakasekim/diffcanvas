# diffcanvas

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-%3E%3D20-10b981.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.6-3178c6.svg)

> Turns a `git diff` into a map of the functions, classes and types it changes and how they use each other. With a second tool that compares two versions of an API schema.

## Quickstart

```bash
npm install && npm run build
node /path/to/diffcanvas/bin/diffcanvas.js                 # uncommitted changes of the repository you are in
node /path/to/diffcanvas/bin/diffcanvas.js HEAD~3..HEAD    # a commit range
node /path/to/diffcanvas/bin/diffcanvas.js --json main...feature
node /path/to/diffcanvas/bin/diffcanvas.js --demo          # a sample diff
```

Options: `--port <n>` (default 4321), `--no-open`, `--help`, `--version`. Wrong use exits with code 2, a range that git cannot read with 1. The page on GitHub Pages works on a pasted or dropped `git diff`, `git format-patch` or `diff -u` file; nothing leaves the browser.

## Diff map

- **Files and counts** match `git diff --numstat`; the tests compare them on random commits with awkward file names. Combined merge diffs (`@@@`) are skipped.
- **Symbols:** every changed line goes to the function, method, class or type around it, judged by declarations and indentation, for TypeScript, JavaScript, Python, Rust and Go. This reads the diff only, not the whole files. Over the history of five TypeScript projects the owner agreed with the TypeScript compiler for 96 % of the 12,400 added lines.
- **Links** go by name: if a changed symbol mentions another changed symbol as `name(`, `name,` or `name)` outside comments and strings, it "uses" it. Two symbols with the same name both get the link. Imports link to the changed file they name.
- **Impact score** (0 to 100): exported +18, type +12, 22 per direct and 8 per direct or indirect user in the diff, 10 or 20 for size, 8 for more lines removed than added. From 28 it is medium, from 52 high.
- **PR health** is a rule of thumb: 100 minus points for size (8 or 18), changed or removed exported signatures (8 each, at most 24), source files that no changed test names (4 each, at most 20), and more than 8 new branch points (10).
- Tour in review order, notes, and export as SVG, PNG and Markdown.

## Schema drift

Compares OpenAPI (JSON or YAML, with endpoints and parameters), JSON Schema, TypeScript interfaces and types, GraphQL, or two plain JSON examples. A side that cannot be read gives an error, never "compatible". Shared request bodies and responses, every media type and webhooks count. Not compared: number and length limits, text patterns, whether unknown fields are allowed (`additionalProperties: false`), responses without a schema, and references to other files. For GraphQL output types the rules are those of graphql-js: a new field is safe, a field that becomes nullable is not. OpenAPI components are judged for both directions, since a component does not say whether it is sent or received.

The generated TypeScript adapter works on nested objects and lists, leaves its input alone, and throws where the schemas do not say which value is right.

## Safety

The server listens on `127.0.0.1` only. `/api/*` refuses foreign `Host` headers (DNS rebinding) and other origins. Ranges must look like git revisions and are passed after `--end-of-options`. The page cannot be framed.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## Verify

```bash
npm test
npm run build
```

The built CLI runs on Node 20+. Building and testing needs Node 22.12 or newer.
