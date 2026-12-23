import type {
  DiffHunk,
  DiffLine,
  ImpactEdge,
  ImpactLevel,
  ImpactNode,
  ParsedFileDiff,
  StoryboardGraph,
  SymbolKind,
} from './types.ts';

function detectLanguage(filePath: string): string {
  if (/\.(tsx?|mts|cts)$/.test(filePath)) return 'typescript';
  if (/\.(jsx?|mjs|cjs)$/.test(filePath)) return 'javascript';
  if (/\.py$/.test(filePath)) return 'python';
  if (/\.rs$/.test(filePath)) return 'rust';
  if (/\.go$/.test(filePath)) return 'go';
  if (/\.css$/.test(filePath)) return 'css';
  return 'text';
}

function moduleGroupFor(filePath: string): string {
  const parts = filePath.split('/');
  if (parts.length <= 1) return 'root';
  if (parts[0] === 'src' && parts.length > 2) return `${parts[0]}/${parts[1]}`;
  return parts[0];
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s*(.*))?$/;

/** Undoes git's C-style quoting of paths with special characters ("a/\\355\\225\\234.ts"). */
function unquotePath(text: string): string {
  if (!text.startsWith('"')) return text;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const body = text.slice(1, text.endsWith('"') ? -1 : undefined);
  const simple: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let i = 0; i < body.length; ) {
    const octal = /^\\([0-3][0-7]{2})/.exec(body.slice(i, i + 4));
    if (octal) {
      bytes.push(parseInt(octal[1], 8));
      i += 4;
    } else if (body[i] === '\\' && simple[body[i + 1]] !== undefined) {
      bytes.push(simple[body[i + 1]]);
      i += 2;
    } else {
      const ch = String.fromCodePoint(body.codePointAt(i)!);
      bytes.push(...encoder.encode(ch));
      i += ch.length;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Path of a "--- " or "+++ " line; null for /dev/null. git ends paths with spaces with a tab, diff -u adds a date after one. */
function headerPath(text: string): string | null {
  const raw = text.startsWith('"') ? unquotePath(text.replace(/"\t?[^"]*$/, '"')) : text.replace(/\t.*$/, '');
  return raw === '/dev/null' ? null : raw;
}

const stripPrefix = (p: string) => p.replace(/^(?:[abciwo])\//, '');

/** Both paths of a "diff --git" line. Unquoted names with spaces are only clear when both are equal. */
function gitHeaderPaths(rest: string): [string, string] {
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest);
  if (quoted) return [stripPrefix(unquotePath(quoted[1])), stripPrefix(unquotePath(quoted[2]))];
  const half = (rest.length - 1) / 2;
  const [left, right] = [stripPrefix(rest.slice(0, half)), stripPrefix(rest.slice(half + 1))];
  if (left === right) return [left, right];
  const m = /^a\/(.+?) b\/(.+)$/.exec(rest);
  return m ? [m[1], m[2]] : [rest, rest];
}

/**
 * Parses `git diff`, `git format-patch` and plain `diff -u` output. The counts in
 * each "@@" header decide where a hunk ends, as in git itself, so neither a mail
 * signature ("-- ") nor text between files is taken for a change. Combined merge
 * diffs ("@@@") have no single old side and are skipped.
 */
export function parseUnifiedDiff(rawDiff: string): ParsedFileDiff[] {
  const lines = rawDiff.replace(/\r\n/g, '\n').split('\n');
  const files: ParsedFileDiff[] = [];
  let current: ParsedFileDiff | null = null;
  let hunk: DiffHunk | null = null;
  let git = false;
  let oldLn = 0;
  let newLn = 0;
  let oldLeft = 0;
  let newLeft = 0;

  const start = (oldPath: string, newPath: string) => {
    current = { path: newPath, oldPath, status: oldPath !== newPath ? 'renamed' : 'modified', language: detectLanguage(newPath), additions: 0, deletions: 0, imports: [], hunks: [] };
    files.push(current);
    hunk = null;
    oldLeft = newLeft = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const cur = current as ParsedFileDiff | null;
    const h = hunk as DiffHunk | null;
    if (cur && h && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith('+')) {
        const content = line.slice(1);
        cur.additions += 1;
        h.lines.push({ type: 'add', oldLine: null, newLine: newLn++, content });
        newLeft -= 1;
        extractImportSpec(content, cur);
        continue;
      }
      if (line.startsWith('-')) {
        cur.deletions += 1;
        h.lines.push({ type: 'del', oldLine: oldLn++, newLine: null, content: line.slice(1) });
        oldLeft -= 1;
        continue;
      }
      if (line.startsWith(' ') || line === '') {
        const content = line.slice(1);
        h.lines.push({ type: 'context', oldLine: oldLn++, newLine: newLn++, content });
        oldLeft -= 1;
        newLeft -= 1;
        extractImportSpec(content, cur);
        continue;
      }
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      oldLeft = newLeft = 0; // The hunk is shorter than its header says.
    }

    if (line.startsWith('diff --git ')) {
      start(...gitHeaderPaths(line.slice(11)));
      git = true;
    } else if (/^diff --(?:cc|combined) /.test(line)) {
      current = null;
      git = true;
    } else if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ') && (!git || (cur && cur.hunks.length === 0))) {
      const from = headerPath(line.slice(4));
      const to = headerPath(lines[i + 1].slice(4));
      i += 1;
      if (from === null && to === null) continue;
      if (!git || !cur) {
        const prefixed = /^a\//.test(from ?? 'a/') && /^b\//.test(to ?? 'b/');
        const clean = (p: string) => (prefixed ? p.slice(2) : p);
        start(clean((from ?? to)!), clean((to ?? from)!));
        if (from === null) current!.status = 'added';
        else if (to === null) current!.status = 'deleted';
        else if (!prefixed) current!.status = 'modified';
      } else if (cur.status !== 'renamed') {
        // Unlike the "diff --git" line these are unambiguous.
        if (to !== null) cur.path = stripPrefix(to);
        if (from !== null) cur.oldPath = stripPrefix(from);
        if (to === null) cur.path = cur.oldPath;
        if (from === null) cur.oldPath = cur.path;
        cur.language = detectLanguage(cur.path);
      }
    } else if (line.startsWith('@@ ') && cur) {
      const hm = HUNK_RE.exec(line);
      if (!hm) continue;
      oldLn = Number(hm[1]);
      newLn = Number(hm[3]);
      oldLeft = Number(hm[2] ?? 1);
      newLeft = Number(hm[4] ?? 1);
      hunk = { header: line, oldStart: oldLn, oldLines: oldLeft, newStart: newLn, newLines: newLeft, contextSymbol: hm[5]?.trim() || undefined, lines: [] };
      cur.hunks.push(hunk);
    } else if (cur && cur.hunks.length === 0) {
      if (line.startsWith('new file mode ')) cur.status = 'added';
      else if (line.startsWith('deleted file mode ')) cur.status = 'deleted';
      else if (/^(?:rename|copy) from /.test(line)) {
        cur.oldPath = unquotePath(line.replace(/^\w+ from /, ''));
        cur.status = line.startsWith('copy') ? 'added' : 'renamed';
      } else if (/^(?:rename|copy) to /.test(line)) {
        cur.path = unquotePath(line.replace(/^\w+ to /, ''));
        cur.language = detectLanguage(cur.path);
      }
    }
  }
  return files;
}

function extractImportSpec(fullLine: string, file: ParsedFileDiff): void {
  const line = fullLine.slice(0, 400);
  const add = (spec: string | undefined) => {
    if (spec && !file.imports.includes(spec)) file.imports.push(spec);
  };
  switch (file.language) {
    case 'typescript':
    case 'javascript':
      add(/^\s*(?:import|export|\})[^'"]*?\bfrom\s*['"]([^'"]+)['"]/.exec(line)?.[1]);
      add(/^\s*import\s*['"]([^'"]+)['"]/.exec(line)?.[1]);
      add(/\b(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/.exec(line)?.[1]);
      break;
    case 'python': {
      const m = /^\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+))/.exec(line);
      add(m?.[1] ?? m?.[2]);
      break;
    }
    case 'rust':
      add(/^\s*(?:pub\s+)?use\s+([\w:]+)/.exec(line)?.[1].replace(/::$/, ''));
      break;
    default:
  }
}

interface ExtractedSymbol {
  name: string;
  kind: SymbolKind;
  exported: boolean;
  signature: string;
}

const IGNORE_NAMES = new Set([
  'if', 'else', 'for', 'while', 'switch', 'case', 'return', 'catch', 'try',
  'await', 'async', 'new', 'typeof', 'const', 'let', 'var', 'function', 'constructor',
]);

function detectSymbolInLine(rawLine: string): ExtractedSymbol | null {
  const line = rawLine.slice(0, 400).trim();
  if (!line || /^(?:\/\/|\/?\*|#)/.test(line)) return null;

  const exported = /^(?:export|pub)\s/.test(line);

  // TypeScript / JS functions & arrow components/handlers
  let m = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^(]*)?\(/.exec(line);
  if (m && !IGNORE_NAMES.has(m[1])) {
    return { name: m[1], kind: 'function', exported, signature: line.slice(0, 96) };
  }

  m = /^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]+)?=>/.exec(line);
  if (m && !IGNORE_NAMES.has(m[1])) {
    return { name: m[1], kind: 'function', exported, signature: line.slice(0, 96) };
  }

  m = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line);
  if (m) {
    return { name: m[1], kind: 'class', exported, signature: line.slice(0, 96) };
  }

  m = /^(impl\b[^{]*?)\s*(?:\{|where\b|$)/.exec(line);
  if (m) return { name: m[1].slice(0, 60), kind: 'class', exported: false, signature: line.slice(0, 96) };

  m = /^type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(?:struct|interface|func)\b/.exec(line);
  if (m) return { name: m[1], kind: 'type', exported: /^[A-Z]/.test(m[1]), signature: line.slice(0, 96) };

  m = /^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|union)\s+([A-Za-z_]\w*)/.exec(line);
  if (m) return { name: m[1], kind: 'type', exported, signature: line.slice(0, 96) };

  m = /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(line);
  if (m) return { name: m[1], kind: 'type', exported, signature: line.slice(0, 96) };

  m = /^(?:export\s+)?(?:declare\s+)?(?:interface|type)\s+([A-Za-z_$][\w$]*)(?=\s*(?:[<={]|extends\b|$))/.exec(line);
  if (m) {
    return { name: m[1], kind: 'type', exported, signature: line.slice(0, 96) };
  }

  // Python / Rust / Go
  m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
  if (m) return { name: m[1], kind: 'function', exported: !m[1].startsWith('_'), signature: line.slice(0, 96) };

  m = /^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|extern(?:\s+"[^"]*")?)\s+)*fn\s+([A-Za-z_]\w*)/.exec(line);
  if (m) return { name: m[1], kind: 'function', exported, signature: line.slice(0, 96) };

  m = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\(/.exec(line);
  if (m) return { name: m[1], kind: 'function', exported: /^[A-Z]/.test(m[1]), signature: line.slice(0, 96) };

  // Class method inside hunk
  m = /^(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*[*#]?([A-Za-z_$][\w$]*)\s*(?:<[^(]*>)?\([^;{}]*\)\s*(?::\s*[^;{}()]+)?\{$/.exec(line);
  if (m && !IGNORE_NAMES.has(m[1])) {
    return { name: m[1], kind: 'method', exported: false, signature: line.slice(0, 96) };
  }

  return null;
}

function symbolFromHunkHeader(headerCtx: string | undefined): ExtractedSymbol | null {
  if (!headerCtx) return null;
  return detectSymbolInLine(headerCtx) ?? {
    name: headerCtx.replace(/[{(:=].*$/, '').replace(/^(?:(?:export|default|const|let|var|static|pub)\s+)+/, '').trim().slice(0, 40) || 'block',
    kind: 'function',
    exported: false,
    signature: headerCtx.slice(0, 96),
  };
}

function joinPath(dir: string, rel: string): string | null {
  const out = dir ? dir.split('/') : [];
  for (const part of rel.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join('/');
}

const withoutExt = (p: string) => p.replace(/\.(?:d\.ts|[cm]?[jt]sx?|py|rs|go|json|css)$/, '');

/** Finds the changed file an import names. Packages and unchanged files give undefined. */
function resolveImportMatch(source: ParsedFileDiff, spec: string, byStem: Map<string, ParsedFileDiff[]>): ParsedFileDiff | undefined {
  const dir = source.path.split('/').slice(0, -1).join('/');
  const lookup = (path: string, exact: boolean): ParsedFileDiff | undefined => {
    for (const target of [path, `${path}/index`, `${path}/mod`, `${path}/__init__`]) {
      const last = target.split('/').pop()!;
      const hit = (byStem.get(last) ?? []).find((f) => {
        const stem = withoutExt(f.path);
        return f !== source && (stem === target || (!exact && stem.endsWith(`/${target}`)));
      });
      if (hit) return hit;
    }
    return undefined;
  };
  if (source.language === 'python') {
    const dots = /^\.*/.exec(spec)![0].length;
    const rest = spec.slice(dots).replace(/\./g, '/');
    if (dots === 0) return lookup(rest, false);
    const base = joinPath(dir, '../'.repeat(dots - 1));
    return base === null ? undefined : lookup([base, rest].filter(Boolean).join('/'), true);
  }
  if (source.language === 'rust') {
    const parts = spec.split('::').filter((x) => !['crate', 'self', 'super'].includes(x));
    for (let n = parts.length; n > 0; n--) {
      const hit = lookup(parts.slice(0, n).join('/'), false);
      if (hit) return hit;
    }
    return undefined;
  }
  if (spec.startsWith('.')) {
    const path = joinPath(dir, spec);
    return path === null ? undefined : lookup(path, true) ?? lookup(withoutExt(path), true);
  }
  // "@/auth/keyring" and "src/auth/keyring" are paths, "react" is a package.
  const path = withoutExt(spec.replace(/^[@~#]\//, ''));
  return path.includes('/') || /^[@~#]\//.test(spec) ? lookup(path, false) : undefined;
}

/** Code of a line without comments, string contents and the name that the line itself defines. */
function callText(content: string): string {
  const code = stripNonCode(content);
  const own = detectSymbolInLine(content);
  if (!own || !/^[\w$]+$/.test(own.name)) return code;
  const at = code.indexOf(own.name);
  return at < 0 ? code : `${code.slice(0, at)}${' '.repeat(own.name.length)};${code.slice(at + own.name.length)}`;
}

/** Blanks strings and line comments, so that words inside them are not read as code. */
export function stripNonCode(content: string): string {
  if (/^\s*(?:\/\/|\*|\/\*|#(?![[!]))/.test(content)) return '';
  let out = '';
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    if (c === '"' || c === "'" || c === '`') {
      let end = i + 1;
      while (end < content.length && content[end] !== c) end += content[end] === '\\' ? 2 : 1;
      // A lone quote is a Rust lifetime or the start of a longer string: keep reading as code.
      if (end >= content.length) out += ' ';
      else {
        // Calls inside a template are code.
        out += c === '`' ? ` ${(content.slice(i, end).match(/\$\{[^}]*\}/g) ?? []).join(' ')} ` : ' "" ';
        i = end;
      }
    } else if (c === '/' && content[i + 1] === '/') break;
    else if (c === '#' && /\s/.test(content[i - 1] ?? ' ') && /[\s!]/.test(content[i + 1] ?? ' ')) break;
    else out += c;
  }
  return out;
}

/** A whole word followed by "(", "," or ")": what callPattern() matches for a plain identifier. */
const CALL_TOKEN_RE = /(?<![A-Za-z0-9_])[A-Za-z0-9_]+(?![A-Za-z0-9_])(?=\s*[(,)])/g;

function callPattern(symbolName: string): RegExp {
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b${escaped}\\b(?:\\s*\\(|\\s*[,)])`);
}

export function countIdentifierCalls(lines: DiffLine[], symbolName: string): number {
  if (symbolName.length < 3) return 0;
  const re = callPattern(symbolName);
  let hits = 0;
  for (const l of lines) {
    if (l.type === 'del') continue;
    if (re.test(callText(l.content))) hits += 1;
  }
  return hits;
}

interface SymbolPart {
  sym: ExtractedSymbol;
  hunks: DiffHunk[];
  adds: number;
  dels: number;
  /** Declaration before and after the change, if the diff shows it. */
  oldSig?: string;
  newSig?: string;
}

const indentOf = (text: string) => /^\s*/.exec(text)![0].replace(/\t/g, '    ').length;

/**
 * Assigns every changed line of a file to the function, method, class or type
 * around it, judged by declarations and indentation. Lines outside of any go to
 * an entry for the file itself. Each changed line is counted exactly once.
 */
function splitBySymbol(f: ParsedFileDiff): SymbolPart[] {
  const parts = new Map<string, SymbolPart>();
  const code = f.language !== 'text' && f.language !== 'css';
  const fileSym: ExtractedSymbol = { name: f.path.split('/').pop() ?? f.path, kind: 'module', exported: false, signature: f.path };
  const partFor = (sym: ExtractedSymbol) => {
    let part = parts.get(sym.name);
    if (!part) parts.set(sym.name, (part = { sym, hunks: [], adds: 0, dels: 0 }));
    return part;
  };

  for (const h of f.hunks) {
    let stack: Array<{ sym: ExtractedSymbol; indent: number }> = [];
    const outer = code ? symbolFromHunkHeader(h.contextSymbol) : null;
    if (outer) stack = [{ sym: outer, indent: 0 }];
    const owners: ExtractedSymbol[] = [];
    let heldFrom = -1; // comments and decorators that wait for the declaration below them
    const open: Array<{ part: SymbolPart; side: 'oldSig' | 'newSig'; lines: number }> = [];

    h.lines.forEach((l, i) => {
      const text = l.content;
      const blank = text.trim() === '';
      let owner = stack[stack.length - 1]?.sym ?? fileSym;
      if (code && !blank) {
        const indent = indentOf(text);
        const closing = /^\s*(?:[)\]}{>]|where\b|else\b|end\b)/.test(text);
        // A declaration's own closing line still belongs to it.
        while (stack.length > 0 && (closing ? indent < stack[stack.length - 1].indent : indent <= stack[stack.length - 1].indent)) stack.pop();
        const parent = stack[stack.length - 1]?.sym;
        const found = !parent || parent.kind === 'class' || parent.kind === 'type' ? detectSymbolInLine(text) : null;
        const isMember = parent && found?.kind === 'method';
        if (found && (found.kind !== 'method' || isMember || indent > 0)) {
          const sym = parent && found.kind === 'function' ? { ...found, kind: 'method' as const } : found;
          stack.push({ sym, indent });
          const part = partFor(sym);
          for (const side of ['oldSig', 'newSig'] as const) {
            if (l.type === (side === 'oldSig' ? 'add' : 'del')) continue;
            part[side] = part[side] === undefined ? '' : `${part[side]}\n`;
            open.push({ part, side, lines: 0 });
          }
          if (heldFrom >= 0) owners.fill(sym, heldFrom, i);
          heldFrom = -1;
        }
        owner = stack[stack.length - 1]?.sym ?? fileSym;
        const waits = !found && /^\s*(?:\/\/|\/?\*|#|@)/.test(text) && owner.kind !== 'function' && owner.kind !== 'method';
        if (waits && heldFrom < 0) heldFrom = i;
        else if (!waits && !found) heldFrom = -1;
      }
      owners.push(owner);

      for (let k = open.length - 1; k >= 0; k--) {
        const o = open[k];
        if (l.type === (o.side === 'oldSig' ? 'add' : 'del')) continue;
        const cut = text.search(o.part.sym.kind === 'function' || o.part.sym.kind === 'method' ? /\{\s*$|=>/ : /[{=]/);
        o.part[o.side] += ` ${(cut < 0 ? text : text.slice(0, cut)).trim()}`;
        if (cut >= 0 || /[:;]\s*$/.test(text) || ++o.lines > 20) open.splice(k, 1);
      }
    });

    for (let i = 0; i < h.lines.length; ) {
      let end = i;
      while (end < h.lines.length && owners[end].name === owners[i].name) end++;
      const lines = h.lines.slice(i, end);
      const adds = lines.filter((l) => l.type === 'add').length;
      const dels = lines.filter((l) => l.type === 'del').length;
      if (adds + dels > 0) {
        const part = partFor(owners[i]);
        const whole = lines.length === h.lines.length;
        const [oldLines, newLines] = [lines.length - adds, lines.length - dels];
        const firstOld = h.oldStart + h.lines.slice(0, i).filter((l) => l.type !== 'add').length;
        const firstNew = h.newStart + h.lines.slice(0, i).filter((l) => l.type !== 'del').length;
        part.hunks.push(whole ? h : { ...h, header: `@@ -${firstOld},${oldLines} +${firstNew},${newLines} @@ ${part.sym.kind === 'module' ? '' : part.sym.name}`.trimEnd(), oldStart: firstOld, oldLines, newStart: firstNew, newLines, lines });
        part.adds += adds;
        part.dels += dels;
      }
      i = end;
    }
  }
  const tidy = (t?: string) => t?.replace(/\s+/g, ' ').trim();
  return [...parts.values()].filter((p) => p.adds + p.dels > 0).sort((a, b) => a.hunks[0].newStart - b.hunks[0].newStart).map((p) => ({ ...p, oldSig: tidy(p.oldSig), newSig: tidy(p.newSig) }));
}

export function buildStoryboardGraph(
  rawDiff: string,
  opts: { title?: string; rangeLabel?: string; isDemo?: boolean } = {},
): StoryboardGraph {
  const files = parseUnifiedDiff(rawDiff);
  const draftNodes: Array<{
    id: string;
    name: string;
    filePath: string;
    moduleGroup: string;
    kind: SymbolKind;
    status: 'added' | 'modified' | 'deleted';
    additions: number;
    deletions: number;
    exported: boolean;
    signature: string;
    hunks: DiffHunk[];
    oldSignature?: string;
    newSignature?: string;
  }> = [];

  const seenIds = new Map<string, number>();
  const uniqueId = (id: string) => {
    const n = (seenIds.get(id) ?? 0) + 1;
    seenIds.set(id, n);
    return n === 1 ? id : `${id}#${n}`;
  };
  for (const f of files) {
    const fileStatus = f.status === 'added' || f.status === 'deleted' ? f.status : 'modified';
    const parts = splitBySymbol(f);
    if (parts.length === 0) {
      // Renames, mode changes and binary files have no lines.
      const name = f.path.split('/').pop() ?? f.path;
      parts.push({ sym: { name, kind: 'module', exported: false, signature: f.path }, hunks: f.hunks, adds: 0, dels: 0 });
    }
    for (const part of parts) {
      const { oldSig, newSig } = part;
      draftNodes.push({
        id: uniqueId(`${f.path}::${part.sym.name}`),
        name: part.sym.name,
        filePath: f.path,
        moduleGroup: moduleGroupFor(f.path),
        kind: part.sym.kind,
        status: fileStatus !== 'modified' ? fileStatus : oldSig === undefined && newSig !== undefined ? 'added' : oldSig !== undefined && newSig === undefined ? 'deleted' : 'modified',
        additions: part.adds,
        deletions: part.dels,
        exported: part.sym.exported,
        signature: part.sym.signature,
        hunks: part.hunks,
        oldSignature: oldSig,
        newSignature: newSig,
      });
    }
  }

  // Link caller/callee + import edges across symbols
  const edges: ImpactEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (source: string, target: string, kind: ImpactEdge['kind'], label: string) => {
    if (source === target) return;
    const key = `${source}->${target}:${kind}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ id: key, source, target, kind, label });
  };

  // Same result as countIdentifierCalls(srcLines, name) > 0, but each source's lines are scanned once:
  // a plain identifier is "called" when it appears as a whole word followed by "(", "," or ")".
  const plainName = /^[A-Za-z0-9_]+$/;
  const fallbackRes = new Map<string, RegExp>();
  for (const src of draftNodes) {
    const srcLines = src.hunks.flatMap((h) => h.lines).filter((l) => l.type !== 'del').map((l) => callText(l.content));
    const calledTokens = new Set<string>();
    for (const l of srcLines) {
      for (const m of l.matchAll(CALL_TOKEN_RE)) calledTokens.add(m[0]);
    }
    for (const dst of draftNodes) {
      if (src.id === dst.id || dst.kind === 'module' || dst.name.length < 3) continue;
      let called: boolean;
      if (plainName.test(dst.name)) {
        called = calledTokens.has(dst.name);
      } else {
        let re = fallbackRes.get(dst.name);
        if (!re) {
          re = callPattern(dst.name);
          fallbackRes.set(dst.name, re);
        }
        called = srcLines.some((l) => re!.test(l));
      }
      if (called) addEdge(src.id, dst.id, 'calls', `uses ${dst.name}`);
    }
  }

  const nodesByFile = new Map<string, typeof draftNodes>();
  for (const n of draftNodes) {
    const list = nodesByFile.get(n.filePath);
    if (list) list.push(n);
    else nodesByFile.set(n.filePath, [n]);
  }
  const byStem = new Map<string, ParsedFileDiff[]>();
  for (const f of files) {
    const stem = withoutExt(f.path.split('/').pop() ?? '');
    const list = byStem.get(stem);
    if (list) list.push(f);
    else byStem.set(stem, [f]);
  }
  const linkedPairs = new Set(edges.map((e) => `${e.source}\n${e.target}`));
  for (const f of files) {
    const primarySrc = nodesByFile.get(f.path)?.[0];
    if (!primarySrc) continue;
    for (const spec of f.imports) {
      const targetFile = resolveImportMatch(f, spec, byStem);
      if (!targetFile) continue;
      const dstNodes = nodesByFile.get(targetFile.path) ?? [];
      for (const dst of dstNodes) {
        const alreadyLinked = linkedPairs.has(`${primarySrc.id}\n${dst.id}`);
        if (!alreadyLinked && dst.exported) {
          linkedPairs.add(`${primarySrc.id}\n${dst.id}`);
          addEdge(primarySrc.id, dst.id, 'imports', `imports ${targetFile.path.split('/').pop()}`);
        }
      }
    }
  }

  // Compute fan-in, fan-out, and transitive impact radius
  const fanInMap = new Map<string, number>();
  const fanOutMap = new Map<string, number>();
  const reverseAdj = new Map<string, string[]>();

  for (const e of edges) {
    fanOutMap.set(e.source, (fanOutMap.get(e.source) ?? 0) + 1);
    fanInMap.set(e.target, (fanInMap.get(e.target) ?? 0) + 1);
    const arr = reverseAdj.get(e.target) ?? [];
    arr.push(e.source);
    reverseAdj.set(e.target, arr);
  }

  // Upstream BFS over integer ids with a visit stamp instead of a fresh Set per node.
  const indexOf = new Map<string, number>();
  for (const d of draftNodes) if (!indexOf.has(d.id)) indexOf.set(d.id, indexOf.size);
  for (const e of edges) {
    if (!indexOf.has(e.source)) indexOf.set(e.source, indexOf.size);
    if (!indexOf.has(e.target)) indexOf.set(e.target, indexOf.size);
  }
  const revIdx: number[][] = Array.from({ length: indexOf.size }, () => []);
  for (const [target, sources] of reverseAdj) {
    revIdx[indexOf.get(target)!] = sources.map((src) => indexOf.get(src)!);
  }
  const stamp = new Uint32Array(indexOf.size);
  const queue = new Int32Array(indexOf.size);
  let epoch = 0;
  const upstreamCount = (startId: string): number => {
    const start = indexOf.get(startId)!;
    epoch += 1;
    stamp[start] = epoch;
    queue[0] = start;
    let tail = 1;
    for (let qi = 0; qi < tail; qi++) {
      for (const prev of revIdx[queue[qi]]) {
        if (stamp[prev] !== epoch) {
          stamp[prev] = epoch;
          queue[tail++] = prev;
        }
      }
    }
    return tail - 1;
  };

  // Group nodes cleanly into columns by moduleGroup/topological tier
  const groupNames = Array.from(new Set(draftNodes.map((n) => n.moduleGroup)));
  const groupOffsets = new Map<string, number>();
  groupNames.forEach((g, idx) => groupOffsets.set(g, idx));
  const rowCounts = new Map<string, number>();

  const nodes: ImpactNode[] = draftNodes.map((d) => {
    const fanIn = fanInMap.get(d.id) ?? 0;
    const fanOut = fanOutMap.get(d.id) ?? 0;
    const upstream = upstreamCount(d.id);
    const churn = d.additions + d.deletions;
    const reasons: string[] = [];

    let score = 0;
    if (d.exported) {
      score += 18;
      reasons.push('Exported public symbol');
    }
    if (d.kind === 'type') {
      score += 12;
      reasons.push('Shared type/contract change');
    }
    if (fanIn > 0) {
      score += fanIn * 22 + upstream * 8;
      reasons.push(`Used by ${fanIn} changed symbol(s), ${upstream} including indirect use`);
    }
    if (churn >= 25) {
      score += 20;
      reasons.push(`Large change (${d.additions}+ / ${d.deletions}-)`);
    } else if (churn >= 10) {
      score += 10;
      reasons.push(`Medium-sized change (${d.additions}+ / ${d.deletions}-)`);
    }
    if (d.deletions > d.additions) {
      score += 8;
      reasons.push('More lines removed than added');
    }
    if (reasons.length === 0) {
      reasons.push('Localized internal change');
    }

    const impact: ImpactLevel = score >= 52 ? 'high' : score >= 28 ? 'medium' : 'low';
    const col = groupOffsets.get(d.moduleGroup) ?? 0;
    const row = rowCounts.get(d.moduleGroup) ?? 0;
    rowCounts.set(d.moduleGroup, row + 1);

    return {
      ...d,
      impact,
      impactScore: Math.min(100, score),
      impactReasons: reasons,
      fanIn,
      fanOut,
      x: 90 + (col % 4) * 320 + (row % 2) * 28,
      y: 80 + row * 145 + Math.floor(col / 4) * 420,
    };
  });

  const totalAdds = files.reduce((s, f) => s + f.additions, 0);
  const totalDels = files.reduce((s, f) => s + f.deletions, 0);

  return {
    title: opts.title ?? 'PR Spatial Storyboard',
    rangeLabel: opts.rangeLabel ?? 'working tree',
    isDemo: Boolean(opts.isDemo),
    generatedAt: new Date().toISOString(),
    nodes,
    edges,
    files,
    stats: {
      filesChanged: files.length,
      symbolsChanged: nodes.length,
      additions: totalAdds,
      deletions: totalDels,
      highImpactCount: nodes.filter((n) => n.impact === 'high').length,
      mediumImpactCount: nodes.filter((n) => n.impact === 'medium').length,
      lowImpactCount: nodes.filter((n) => n.impact === 'low').length,
    },
  };
}
