import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startCli } from '../src/cli/server.ts';
import { isSafeGitRange } from '../src/cli/security.ts';
import { compareSchemas, generateMigrationAdapter } from '../src/core/schemaDrift.ts';

const drift = (a: unknown, b: unknown) => compareSchemas(JSON.stringify(a), JSON.stringify(b)).items.map((i) => `${i.severity} ${i.kind} ${i.path}`);
const object = (properties: unknown, required: string[] = []) => ({ type: 'object', properties, required });
const text = { type: 'string' };
const whole = { type: 'integer' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });

describe('OpenAPI bodies', () => {
  const api = (post: unknown, components: unknown = {}) => ({ openapi: '3.0.0', components, paths: { '/a': { post } } });

  it('are found behind references to shared request bodies and responses', () => {
    const op = { requestBody: { $ref: '#/components/requestBodies/P' }, responses: { 200: { $ref: '#/components/responses/P' } } };
    const shared = (send: unknown, get: unknown) => api(op, { requestBodies: { P: json(send) }, responses: { P: json(get) } });
    expect(drift(shared(object({ a: text }), object({ x: text })), shared(object({ a: whole }), object({})))).toEqual([
      'breaking removed POST /a 200.x',
      'breaking type-changed POST /a body.a',
    ]);
  });

  it('are compared for every media type', () => {
    const body = (a: unknown, b: unknown) => api({ requestBody: { content: { 'application/xml': { schema: object({ a }) }, 'application/json': { schema: object({ a: b }) } } } });
    expect(drift(body(text, text), body(text, whole))).toEqual(['breaking type-changed POST /a body.a']);
    expect(drift(body(text, text), body(whole, text))).toEqual(['breaking type-changed POST /a body (application/xml).a']);
  });

  it('that become required break the callers, unless the operation is new', () => {
    const body = (required: boolean) => ({ requestBody: { required, ...json(object({})) } });
    expect(drift(api(body(false)), api(body(true)))).toEqual(['breaking required-changed POST /a body']);
    expect(drift(api({}), api(body(true)))).toEqual(['breaking added POST /a body']);
    expect(drift({ openapi: '3.0.0', paths: { '/b': { get: {} } } }, { openapi: '3.0.0', paths: { '/b': { get: {} }, '/a': { post: body(true) } } })).toEqual(['additive added POST /a', 'additive added POST /a body']);
  });

  it('of webhooks count too, and a reference to itself ends', () => {
    const hook = (schema: unknown) => ({ openapi: '3.1.0', webhooks: { paid: { post: { requestBody: json(schema) } } } });
    expect(drift(hook(object({ a: text })), hook(object({})))).toEqual(['breaking removed POST webhook paid body.a']);
    const loop = api({ requestBody: { $ref: '#/components/requestBodies/P' } }, { requestBodies: { P: { $ref: '#/components/requestBodies/P' } } });
    expect(drift(loop, loop)).toEqual([]);
  });
});

describe('JSON Schema', () => {
  it('sees changes in maps, tuples and name patterns', () => {
    const map = (v: unknown) => object({ m: { type: 'object', additionalProperties: v } });
    expect(drift(map(text), map(whole))).toEqual(['breaking type-changed m']);
    expect(drift(map(text), map(true))).toEqual(['warning type-changed m']);
    expect(drift(map(true), map({}))).toEqual([]);
    expect(drift(object({ t: { type: 'array', prefixItems: [text] } }), object({ t: { type: 'array', prefixItems: [whole] } }))).toEqual(['breaking type-changed t']);
    expect(drift({ type: 'object', patternProperties: { '^x': text } }, { type: 'object', patternProperties: { '^x': whole } })).toEqual(['breaking type-changed (names like ^x)']);
  });

  it('sees the fields of an object that may be null and of every option of a union', () => {
    const nullable = (o: unknown) => object({ a: { anyOf: [o, { type: 'null' }] } });
    expect(drift(nullable(object({ x: text })), nullable(object({ x: whole })))).toEqual(['breaking type-changed a.x']);
    const union = (o: unknown) => object({ a: { oneOf: [object({ k: text }), o] } });
    const report = compareSchemas(JSON.stringify(union(object({ x: text }))), JSON.stringify(union(object({ x: whole }))));
    expect(report.items.map((i) => i.path)).toEqual(['a.(option 2).x']);
    // Which option a value is cannot be told, so the adapter leaves it to a person.
    expect(generateMigrationAdapter(report)).toContain('// By hand: Incompatible type change on "a.(option 2).x"');
  });
});

it('a JSON example with a list is read to its end', () => {
  expect(drift([{ a: 1 }, { a: 2, b: 'x' }], [{ a: 1 }])).toEqual(['breaking removed [].b']);
  expect(drift({ l: [1, 'x'] }, { l: ['x', 1] })).toEqual([]);
  expect(drift({ l: [{ a: 1 }, { a: 1 }] }, { l: [{ a: 1 }, {}] })).toEqual(['warning required-changed l[].a']);
});

describe('git', () => {
  const root = mkdtempSync(join(tmpdir(), 'dc-git2-'));
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...a], { encoding: 'utf8', stdio: 'pipe' });
  const repo = join(root, 'repo');
  const files = async (cwd: string, ...args: string[]) => {
    let out = '';
    const from = process.cwd();
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += s), true));
    process.chdir(cwd);
    try {
      await startCli(['--json', ...args]);
    } finally {
      process.chdir(from);
      write.mockRestore();
    }
    return (JSON.parse(out) as { files: Array<{ path: string }> }).files.map((f) => f.path);
  };

  beforeAll(() => {
    const lib = join(root, 'lib');
    for (const r of [lib, repo]) {
      mkdirSync(r);
      git(r, 'init', '-q');
      writeFileSync(join(r, 'top.ts'), '1\n');
      git(r, 'add', '.');
      git(r, 'commit', '-q', '-m', '1');
    }
    mkdirSync(join(repo, 'sub'));
    writeFileSync(join(repo, 'sub/a.ts'), '1\n');
    git(repo, 'submodule', '--quiet', 'add', lib, 'lib');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', '2');
    writeFileSync(join(repo, 'top.ts'), '2\n');
    writeFileSync(join(repo, 'sub/a.ts'), '2\n');
    git(join(repo, 'lib'), 'commit', '-q', '--allow-empty', '-m', 'x');
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('settings of the user do not hide files', async () => {
    git(repo, 'config', 'diff.relative', 'true');
    git(repo, 'config', 'diff.submodule', 'log');
    expect(await files(join(repo, 'sub'))).toEqual(['lib', 'sub/a.ts', 'top.ts']);
  });

  it('takes every branch name that git allows', async () => {
    for (const name of ['feat/#12-login', '기능', 'fix+more', "it's", 'a%b']) {
      git(repo, 'branch', name);
      expect(isSafeGitRange(name), name).toBe(true);
      expect(await files(repo, `HEAD~1..${name}`), name).toContain('sub/a.ts');
    }
    for (const bad of ['-x', '--output=x', 'a b', 'a\tb', 'HEAD:top.ts', 'a\u202eb', 'a?', 'a*', 'a[b', 'a\\b']) expect(isSafeGitRange(bad), bad).toBe(false);
  });
});
