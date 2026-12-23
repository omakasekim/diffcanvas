import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { transformSync } from 'esbuild';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildStoryboardGraph, parseUnifiedDiff } from '../src/core/diffParser.ts';
import * as demos from '../src/core/demoDataset.ts';
import { computePrMetrics, countBranches } from '../src/core/prMetrics.ts';
import { compareSchemas, generateMigrationAdapter, parseSchemaInput } from '../src/core/schemaDrift.ts';
import { buildStoryboardSvg } from '../src/core/svgExport.ts';
import { pairSplitLines } from '../src/core/splitView.ts';

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 28 });

function rng(seed: number) {
  return (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
}

describe('the diff parser agrees with git', () => {
  const repo = mkdtempSync(join(tmpdir(), 'dc-git-'));
  afterAll(() => rmSync(repo, { recursive: true, force: true }));
  it('counts as git --numstat does over 40 random commits with awkward names and contents', () => {
    git(repo, 'init', '-q');
    const r = rng(5);
    const names = ['a b/x b/y.ts', 'plain.ts', '한글.ts', 'q"uote.py', 'tab\there.ts', 'dir/-- a.sql', 'trail .md', 'b/b.go'];
    const bits = ['-- a/x', '++ b/x', '@@ -1 +1 @@', 'diff --git a/x b/x', '', ' ', 'x', '\\ No newline', '--- a/q', '+++ b/q', 'fn a() {'];
    const text = () => Array.from({ length: r(30) }, () => bits[r(bits.length)]).join('\n') + (r(2) ? '\n' : '');
    git(repo, 'commit', '-q', '--allow-empty', '-m', '0');
    for (let i = 0; i < 40; i++) {
      for (let k = 0; k < 3; k++) {
        const name = names[r(names.length)];
        mkdirSync(dirname(join(repo, name)), { recursive: true });
        if (r(5) === 0) rmSync(join(repo, name), { force: true });
        else writeFileSync(join(repo, name), text());
      }
      if (i === 20 || i === 30) git(repo, 'mv', '-k', 'plain.ts', 'moved to.ts');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '--allow-empty', '-m', 'x');
      const fields = git(repo, 'diff', '--numstat', '-z', 'HEAD~1', 'HEAD').split('\0');
      const want: string[] = [];
      for (let k = 0; k < fields.length; k++) {
        const m = /^(\d+)\t(\d+)\t([\s\S]*)$/.exec(fields[k]);
        if (!m) continue;
        want.push(`${m[3] || fields[k + 2]} ${m[1]} ${m[2]}`);
        if (!m[3]) k += 2;
      }
      const show = (raw: string) => parseUnifiedDiff(raw).map((f) => `${f.path} ${f.additions} ${f.deletions}`);
      expect(show(git(repo, 'diff', 'HEAD~1', 'HEAD'))).toEqual(want);
      expect(show(git(repo, 'format-patch', '-1', '--stdout'))).toEqual(want);
    }
  }, 60000);
  it('reads plain diff -u output', () => {
    const [f] = parseUnifiedDiff('--- old/a.ts\t2026-01-01 00:00:00\n+++ new/a.ts\t2026-01-01 00:00:00\n@@ -1 +1,2 @@\n-a\n+b\n+c\n');
    expect(f).toMatchObject({ path: 'new/a.ts', additions: 2, deletions: 1 });
  });
  it('every sample has hunk headers that match its lines', () => {
    for (const d of Object.values(demos)) {
      for (const h of parseUnifiedDiff(d).flatMap((f) => f.hunks)) {
        expect([h.header, h.lines.filter((l) => l.type !== 'add').length, h.lines.filter((l) => l.type !== 'del').length]).toEqual([h.header, h.oldLines, h.newLines]);
      }
    }
  });
});

const newFile = (path: string, body: string) => {
  const lines = body.split('\n');
  return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
};
const names = (d: string) => buildStoryboardGraph(d).nodes.map((n) => `${n.kind} ${n.name} +${n.additions}-${n.deletions}`);

describe('symbols', () => {
  it('finds every function, class and method of a file, not one per hunk', () => {
    expect(
      names(newFile('a.ts', 'import x from "y";\n\n/** Doc */\nexport function one(\n  a: string,\n): void {\n  const inner = () => 1;\n}\nexport class Box<T> {\n  size = 1;\n  put(x: T): void {\n    if (x) {\n    }\n  }\n}\nconst two = async (a) => {\n};')),
    ).toEqual(['module a.ts +2-0', 'function one +6-0', 'class Box +3-0', 'method put +4-0', 'function two +2-0']);
    expect(names(newFile('a.py', 'class A:\n    @prop\n    def f(self):\n        return 1\n\ndef g(\n    x,\n) -> int:\n    return 2'))).toEqual(['class A +1-0', 'method f +4-0', 'function g +4-0']);
    expect(names(newFile('a.rs', 'pub struct P {\n    x: u8,\n}\nimpl P {\n    pub async fn go(&self) {\n    }\n}'))).toEqual(['type P +3-0', 'class impl P +2-0', 'method go +2-0']);
  });
  it('gives nodes their own state and unique ids', () => {
    const g = buildStoryboardGraph('diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,3 @@\n-function a() {}\n+function b() {}\n function c() {\n-  1;\n+  2;\n');
    expect(g.nodes.map((n) => [n.name, n.status])).toEqual([['a', 'deleted'], ['b', 'added'], ['c', 'modified']]);
  });
  it('comments, strings and same-named declarations are not calls', () => {
    const g = buildStoryboardGraph(newFile('a.ts', 'function load() {\n}\nfunction other() {\n  // load()\n  log("load()");\n}') + newFile('b.ts', 'function load() {\n}'));
    expect(g.edges).toEqual([]);
  });
  it('an import links to the file it names, not to one with the same last name', () => {
    const e = (spec: string) => buildStoryboardGraph(newFile('src/a/m.ts', `import {\n  q\n} from '${spec}';`) + newFile('src/b/util.ts', 'export function q() {}')).edges.length;
    expect([e('./util'), e('../b/util'), e('../b/util.js'), e('@/b/util'), e('util')]).toEqual([0, 1, 1, 1, 0]);
  });
  it('reads a minified line quickly', () => {
    const t = Date.now();
    for (const unit of ['import from ', 'a(b)', 'const a = (', '"', '\\', '((((', ') : a ']) buildStoryboardGraph(newFile('a.ts', unit.repeat(100000)));
    expect(Date.now() - t).toBeLessThan(3000);
  });
});

describe('review figures', () => {
  it('counts && and || with spaces around them, not optional types or ?.', () => {
    expect(countBranches('if (a && b || c ?? d) x = y ? 1 : 2;', 'a.ts')).toBe(5);
    expect(countBranches('f(a?: string) { b?.c; } // if && ', 'a.ts')).toBe(0);
    expect(countBranches('} else if (a) {', 'a.ts')).toBe(1);
    expect(countBranches('elif a and b:', 'a.py')).toBe(2);
    expect(countBranches('let x = f()?;', 'a.rs')).toBe(0);
  });
  it('a changed body is no signature change, a changed parameter is', () => {
    const d = (a: string, b: string) => computePrMetrics(buildStoryboardGraph(`diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,4 +1,4 @@\n export function f(\n${a}${b} }\n`)).breakingSignatureNodes;
    expect(d('-  a: string,\n+  a: number,\n', ' ): void {\n')).toEqual(['f']);
    expect(d('   a: string,\n ): void {\n-  x();\n+  y();\n', '')).toEqual([]);
  });
  it('latest.ts is not a test file', () => {
    expect(computePrMetrics(buildStoryboardGraph(newFile('src/latest.ts', 'x'))).untestedFiles).toEqual(['src/latest.ts']);
    expect(computePrMetrics(buildStoryboardGraph(newFile('README.md', 'x'))).summaryBadges[3].label).toBe('No source files');
  });
});

describe('schema comparison', () => {
  const sev = (a: unknown, b: unknown) => compareSchemas(typeof a === 'string' ? a : JSON.stringify(a), typeof b === 'string' ? b : JSON.stringify(b)).items.map((i) => `${i.severity} ${i.kind} ${i.path}`);
  it('says that it could not read a side instead of "compatible"', () => {
    for (const bad of ['{"a": ', '', 'hello world', '{}']) {
      expect(compareSchemas('{"type":"object","properties":{"a":{"type":"string"}}}', bad).error, bad).toBeTruthy();
    }
  });
  it('sees changes inside lists, references, enums and unions', () => {
    const wrapSchema = (a: unknown) => ({ type: 'object', properties: { a } });
    expect(sev(wrapSchema({ type: 'array', items: { type: 'string' } }), wrapSchema({ type: 'array', items: { type: 'integer' } }))).toEqual(['breaking type-changed a']);
    expect(sev(wrapSchema({ type: 'string' }), wrapSchema({ type: 'string', nullable: true }))).toEqual(['warning type-changed a']);
    expect(sev(wrapSchema({ anyOf: [{ type: 'string' }, { type: 'integer' }] }), wrapSchema({ type: 'string' }))).toEqual(['breaking type-changed a']);
    const doc = (e: string[]) => ({ openapi: '3.1.0', components: { schemas: { Currency: { type: 'string', enum: e } } } });
    expect(sev(doc(['USD', 'EUR']), doc(['USD']))).toEqual(['breaking enum-changed Currency']);
  });
  it('sees a removed endpoint and a new required parameter, in YAML too', () => {
    const y = (extra: string, path = '/users') => `openapi: 3.0.0\npaths:\n  ${path}:\n    get:\n      parameters:\n        - {name: q, in: query, schema: {type: string}}\n${extra}      responses: {}\n`;
    expect(sev(y(''), y('', '/people'))).toEqual(['breaking removed GET /users', 'additive added GET /people']);
    expect(sev(y(''), y('        - {name: org, in: query, required: true, schema: {type: string}}\n'))).toEqual(['breaking added GET /users.query:org']);
  });
  it('reads TypeScript on one line, nested, without semicolons and across lines', () => {
    const f = (s: string) => [...parseSchemaInput(s).fields.values()].map((x) => `${x.path}${x.required || x.keys.length === 0 ? '' : '?'}: ${x.type}`);
    expect(f("export interface A { a: string; b?: number }")).toEqual(['A: object', 'A.a: string', 'A.b?: number']);
    expect(f("type A = {\n  a: { b: string, 'c-d'?: Array<{ x: 1 }> }\n  readonly e: 'x' |\n    'y'\n  f(a: string): void\n}")).toEqual(['A: object', 'A.a: object', 'A.a.b: string', "A.a.c-d?: Array<{x: 1}>", "A.e: 'x' | 'y'", 'A.f: (a: string): void']);
    expect(sev("interface A { r: 'a' | 'b' }", 'interface A { r: "b" | "a" }')).toEqual([]);
    expect(sev("interface A { r: 'a' | 'b' }", "interface A { r: 'a' }")).toEqual(['breaking enum-changed A.r']);
  });
  it('finds the same members as the TypeScript compiler in 300 random interfaces', () => {
    const r = rng(77);
    const type = (d: number): string => {
      const k = r(d > 2 ? 6 : 10);
      return [() => 'string', () => 'number[]', () => "'a' | \"b\"", () => 'Map<string, number>', () => '(x: number) => void', () => '[string, number]', () => `{ ${body(d + 1)} }`, () => `${type(d + 1)} | null`, () => `Array<${type(d + 1)}>`, () => 'Record<string, { q: 1 }>'][k]();
    };
    const body = (d: number): string => Array.from({ length: 1 + r(4) }, (_, i) => `${r(4) ? '' : 'readonly '}m${i}${r(3) ? '' : '?'}: ${type(d)}`).join([';', ';\n', '\n', ','][r(4)] + ' ');
    for (let i = 0; i < 300; i++) {
      const src = `interface T { ${body(0)} }`;
      const want: string[] = [];
      const visit = (node: ts.NodeArray<ts.TypeElement>, prefix: string) => {
        for (const m of node) {
          if (!ts.isPropertySignature(m)) continue;
          const path = `${prefix}.${m.name.getText()}`;
          want.push(`${path} ${!m.questionToken}`);
          // The fields of `{ ... } | null` count too.
          const t = m.type && ts.isUnionTypeNode(m.type) ? m.type.types[0] : m.type;
          if (t && ts.isTypeLiteralNode(t)) visit(t.members, path);
        }
      };
      const file = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true);
      visit((file.statements[0] as ts.InterfaceDeclaration).members, 'T');
      const got = [...parseSchemaInput(src).fields.values()].filter((x) => x.keys.length > 0).map((x) => `${x.path} ${x.required}`);
      expect(got.sort(), src).toEqual(want.sort());
    }
  });
  it('reads GraphQL arguments, enums and descriptions', () => {
    expect(sev('"""\ntype X { a: Int }\n"""\ntype Q { user(id: ID!): U @x(a: 1) }\nenum E { A B }', 'type Q { user(id: ID!, org: ID!): U }\nenum E { A }')).toEqual(['breaking enum-changed E', 'breaking added Q.user.(args).org']);
  });
  it('writes an adapter that runs and changes the right place', () => {
    const run = (a: unknown, b: unknown, input: unknown) => {
      const js = transformSync(generateMigrationAdapter(compareSchemas(JSON.stringify(a), JSON.stringify(b))), { loader: 'ts', format: 'cjs' }).code;
      const m = { exports: {} as Record<string, (x: unknown) => unknown> };
      new Function('module', 'exports', js)(m, m.exports);
      return Object.values(m.exports)[0](input);
    };
    const o = (properties: unknown, required: string[] = []) => ({ type: 'object', properties, required });
    const before = o({ zip: { type: 'string' }, adr: o({ zip: { type: 'string' } }), l: { type: 'array', items: o({ n: { type: 'string' } }) } });
    const after = o({ zip: { type: 'string' }, adr: o({}), l: { type: 'array', items: o({ n: { type: 'integer' }, u: { type: 'string', default: 'kg' } }, ['u']) } });
    const input = { zip: '1', adr: { zip: '2' }, l: [{ n: '5' }, { u: 'g' }] };
    expect(run(before, after, input)).toEqual({ zip: '1', adr: {}, l: [{ n: 5, u: 'kg' }, { u: 'g' }] });
    expect(input.adr.zip).toBe('2');
    expect(() => run(before, after, { l: [{ n: 'five' }] })).toThrow(/not a number/);
    expect(() => run(o({}), o({ id: { type: 'integer' } }, ['id']), {})).toThrow(/required in v2/);
  });
  it('survives odd input', () => {
    for (const s of ['interface A {', 'type A =', 'interface A { a: { b: ', 'type A { a(', 'enum', 'union A = ', 'type A = {'.repeat(50), '{"$ref":"#"}', '[]', '{"properties":{"__proto__":{"type":"string"}}}', 'openapi: 3\npaths: 5', 'interface ' + '<'.repeat(5000)]) {
      expect(() => generateMigrationAdapter(compareSchemas(s, s)), s.slice(0, 40)).not.toThrow();
    }
  });
});

describe('views', () => {
  it('pairs a block of removed lines with the added lines in order', () => {
    const l = (type: 'add' | 'del', content: string) => ({ type, content, oldLine: 1, newLine: 1 });
    expect(pairSplitLines([l('del', 'a'), l('del', 'b'), l('add', 'A'), l('add', 'B'), l('add', 'C')]).map((x) => [x.oldText, x.newText])).toEqual([['a', 'A'], ['b', 'B'], ['', 'C']]);
  });
  it('keeps cards with negative positions inside the exported picture', () => {
    const g = buildStoryboardGraph(newFile('a.ts', 'function a() {}'));
    g.nodes[0].x = -300;
    expect(buildStoryboardSvg(g.nodes, g.edges)).toMatch(/viewBox="-380 0 /);
  });
});

describe('the real CLI', () => {
  const root = mkdtempSync(join(tmpdir(), 'dc-cli-'));
  const bin = join(__dirname, '..', 'bin', 'diffcanvas.js');
  const port = 9866;
  let child: ChildProcess;
  const run = (cwd: string, ...args: string[]) => {
    try {
      return { code: 0, out: execFileSync('node', [bin, ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }) };
    } catch (e) {
      const x = e as { status: number; stdout: string; stderr: string };
      return { code: x.status, out: x.stdout + x.stderr };
    }
  };
  beforeAll(async () => {
    execFileSync('npm', ['run', 'build:cli'], { cwd: join(__dirname, '..'), stdio: 'pipe' });
    git(root, 'init', '-q');
    writeFileSync(join(root, 'a.ts'), 'function a() {\n}\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', '1');
    git(root, 'config', 'diff.noprefix', 'true');
    git(root, 'config', 'color.ui', 'always');
    child = spawn('node', [bin, '--no-open', '--port', String(port)], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => child.stdout!.once('data', r));
  }, 30000);
  afterAll(() => {
    child.kill();
    rmSync(root, { recursive: true, force: true });
  });
  const graph = async (q = '') => (await fetch(`http://127.0.0.1:${port}/api/graph${q}`)).json();
  it('never shows sample data for a real repository', async () => {
    expect(await graph('?range=nope')).toMatchObject({ error: expect.stringContaining('nope') });
    const first = await graph();
    expect(first.isDemo).toBe(false);
    expect(first.nodes).toEqual([]);
    expect(first.notice).toMatch(/no changes/i);
  });
  it('shows staged and unstaged changes of one file once, whatever git is configured to print', async () => {
    appendFileSync(join(root, 'a.ts'), 'function b() {\n}\n');
    git(root, 'add', '.');
    appendFileSync(join(root, 'a.ts'), 'function c() {\n}\n');
    writeFileSync(join(root, 'new.ts'), 'x\n');
    const g = await graph();
    expect(g.stats).toMatchObject({ filesChanged: 1, additions: 4 });
    expect(g.nodes.map((n: { name: string; filePath: string }) => [n.name, n.filePath])).toEqual([['b', 'a.ts'], ['c', 'a.ts']]);
    expect(g.notice).toMatch(/1 untracked/);
  });
  it('survives a request that is not a valid URL', async () => {
    const { request } = await import('node:http');
    expect(await new Promise((r, no) => request({ port, host: '127.0.0.1', path: '//' }, (x) => r(x.statusCode)).on('error', no).end())).toBe(400);
    expect((await fetch(`http://127.0.0.1:${port}/api/health`)).status).toBe(200);
  });
  it('--json prints the graph; wrong use fails with a message', () => {
    expect(JSON.parse(run(root, '--json').out).stats.additions).toBe(4);
    expect(run(root, '--json', 'nope').code).toBe(1);
    expect(run(tmpdir(), '--json').code).toBe(1);
    expect(run(root, '--nope').code).toBe(2);
    expect(run(root, '--port', 'x').code).toBe(2);
    const taken = run(root, '--no-open', '--port', String(port));
    expect(taken.code).toBe(1);
    expect(taken.out).toMatch(/already in use/);
  });
});
