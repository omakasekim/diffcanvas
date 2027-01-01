import { parseDocument } from 'yaml';

export type DriftSeverity = 'breaking' | 'warning' | 'additive';
export type SchemaFormat = 'json-schema' | 'openapi' | 'typescript' | 'graphql' | 'json-example';

export interface SchemaField {
  path: string;
  /** Type the field belongs to; '' for a schema with one unnamed root. */
  root: string;
  /** Keys from the root value to the field. '[]' stands for the items of a list. */
  keys: string[];
  type: string;
  required: boolean;
  enumValues?: string[];
  description?: string;
  defaultValue?: unknown;
  /** Fields that servers return: a new one never breaks a reader (GraphQL output types). */
  outputOnly?: boolean;
}

export interface SchemaDriftItem {
  id: string;
  path: string;
  severity: DriftSeverity;
  kind: 'removed' | 'added' | 'type-changed' | 'required-changed' | 'enum-changed';
  before?: string;
  after?: string;
  reason: string;
  migrationAction: string;
}

export interface SchemaDriftReport {
  format: SchemaFormat;
  beforeCount: number;
  afterCount: number;
  items: SchemaDriftItem[];
  counts: {
    breaking: number;
    warning: number;
    additive: number;
  };
  riskScore: number;
  checklist: Array<{ id: string; severity: DriftSeverity; text: string; path: string }>;
  /** Set when a side could not be read. The comparison then says nothing about compatibility. */
  error?: string;
  /** The compared fields, for the adapter. Not part of the JSON export. */
  fields?: Map<string, SchemaField>;
}

type Dict = Record<string, unknown>;
type Fields = Map<string, SchemaField>;
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);

function put(out: Fields, root: string, keys: string[], rest: Omit<SchemaField, 'path' | 'root' | 'keys'>): void {
  const path = keys.reduce((p, k) => (k === '[]' ? `${p}[]` : p ? `${p}.${k}` : k), root);
  if (!out.has(path)) out.set(path, { path, root, keys, ...rest });
}

// ---------------------------------------------------------------- JSON Schema and OpenAPI

const MAX_DEPTH = 24;

function refName(ref: unknown): string {
  return String(ref).split('/').pop() || 'ref';
}

function jsonType(s: unknown, depth = 0): string {
  if (s === false) return 'never';
  if (!isDict(s) || depth > MAX_DEPTH) return 'any';
  if (typeof s.$ref === 'string') return refName(s.$ref);
  for (const [key, glue] of [['oneOf', ' | '], ['anyOf', ' | '], ['allOf', ' & ']] as const) {
    if (Array.isArray(s[key])) return Array.from(new Set((s[key] as unknown[]).map((x) => jsonType(x, depth + 1)))).join(glue);
  }
  let types = Array.isArray(s.type) ? s.type.map(String) : typeof s.type === 'string' ? [s.type] : [];
  if (types.length === 0) {
    if (isDict(s.properties)) types = ['object'];
    else if (s.items !== undefined) types = ['array'];
    else if (Array.isArray(s.enum)) types = Array.from(new Set(s.enum.map((v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v))));
    else return 'any';
  }
  const format = typeof s.format === 'string' ? `(${s.format})` : '';
  const list = () =>
    Array.isArray(s.prefixItems) ? `[${s.prefixItems.map((x) => jsonType(x, depth + 1)).join(', ')}]` : `${wrap(jsonType(s.items ?? {}, depth + 1))}[]`;
  const object = () => {
    const value = isDict(s.additionalProperties) ? jsonType(s.additionalProperties, depth + 1) : 'any';
    return value === 'any' ? 'object' : `Record<string, ${value}>`;
  };
  const named = types.map((t) => (t === 'array' ? list() : t === 'object' ? object() : t === 'string' || t === 'integer' || t === 'number' ? `${t}${format}` : t));
  if (s.nullable === true && !named.includes('null')) named.push('null');
  return named.join(' | ');
}
const wrap = (t: string) => (/[|&]/.test(t) ? `(${t})` : t);

function enumOf(s: unknown): string[] | undefined {
  if (!isDict(s)) return undefined;
  if (s.const !== undefined) return [JSON.stringify(s.const)];
  return Array.isArray(s.enum) ? s.enum.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))) : undefined;
}

function walkJsonSchema(schema: unknown, root: string, keys: string[], out: Fields, depth = 0): void {
  if (!isDict(schema) || depth > MAX_DEPTH) return;
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  if (isDict(schema.properties)) {
    for (const [key, sub] of Object.entries(schema.properties)) {
      const d = isDict(sub) ? sub : {};
      put(out, root, [...keys, key], {
        type: jsonType(sub),
        required: required.has(key),
        enumValues: enumOf(sub),
        description: typeof d.description === 'string' ? d.description : undefined,
        defaultValue: d.default,
      });
      walkJsonSchema(sub, root, [...keys, key], out, depth + 1);
    }
  }
  if (isDict(schema.items)) {
    if (enumOf(schema.items)) put(out, root, [...keys, '[]'], { type: jsonType(schema.items), required: true, enumValues: enumOf(schema.items) });
    walkJsonSchema(schema.items, root, [...keys, '[]'], out, depth + 1);
  }
  if (Array.isArray(schema.prefixItems)) schema.prefixItems.forEach((item, n) => walkJsonSchema(item, root, [...keys, `(item ${n + 1})`], out, depth + 1));
  if (isDict(schema.additionalProperties)) walkJsonSchema(schema.additionalProperties, root, [...keys, '*'], out, depth + 1);
  if (isDict(schema.patternProperties)) {
    for (const [pattern, sub] of Object.entries(schema.patternProperties)) {
      put(out, root, [...keys, `(names like ${pattern})`], { type: jsonType(sub), required: false, enumValues: enumOf(sub) });
      walkJsonSchema(sub, root, [...keys, `(names like ${pattern})`], out, depth + 1);
    }
  }
  // "anyOf: [{...}, {type: null}]" is an object that may be null; with more objects each is an option of its own.
  for (const key of ['oneOf', 'anyOf'] as const) {
    if (!Array.isArray(schema[key])) continue;
    const options = (schema[key] as unknown[]).filter((o) => !(isDict(o) && o.type === 'null'));
    options.forEach((o, n) => walkJsonSchema(o, root, options.length === 1 ? keys : [...keys, `(option ${n + 1})`], out, depth + 1));
  }
  // The members of allOf hold together, so their fields are fields of this object.
  if (Array.isArray(schema.allOf)) for (const part of schema.allOf) walkJsonSchema(part, root, keys, out, depth + 1);
}

/** Records a named schema: the type itself (for enums and scalars) and its fields. */
function namedSchema(name: string, schema: unknown, out: Fields, required = false): void {
  put(out, name, [], { type: jsonType(schema), required, enumValues: enumOf(schema) });
  walkJsonSchema(schema, name, [], out);
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

/** Follows "#/components/..." references inside the document. */
function deref(doc: Dict, value: unknown): unknown {
  let at = value;
  for (let hops = 0; hops < 10 && isDict(at) && typeof at.$ref === 'string' && at.$ref.startsWith('#/'); hops++) {
    let target: unknown = doc;
    for (const part of at.$ref.slice(2).split('/')) {
      const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
      target = isDict(target) && Object.hasOwn(target, key) ? target[key] : undefined;
    }
    at = target;
  }
  return at;
}

function walkOpenApi(doc: Dict, out: Fields): void {
  const components = isDict(doc.components) ? doc.components : {};
  const schemas = isDict(components.schemas) ? components.schemas : isDict(doc.definitions) ? doc.definitions : {};
  for (const [name, schema] of Object.entries(schemas)) namedSchema(name, schema, out);
  /** Records the schema of a request or response body, one per media type. The name of JSON is left out. */
  const body = (name: string, raw: unknown) => {
    const holder = deref(doc, raw);
    if (!isDict(holder)) return;
    const required = holder.required === true;
    if (holder.schema !== undefined) namedSchema(name, holder.schema, out, required);
    for (const [media, m] of Object.entries(isDict(holder.content) ? holder.content : {})) {
      if (isDict(m) && m.schema !== undefined) namedSchema(/^application\/json\b/.test(media) ? name : `${name} (${media})`, m.schema, out, required);
    }
  };
  const routes = [...Object.entries(isDict(doc.paths) ? doc.paths : {}), ...Object.entries(isDict(doc.webhooks) ? doc.webhooks : {}).map(([k, v]) => [`webhook ${k}`, v] as const)];
  for (const [path, rawItem] of routes) {
    const item = deref(doc, rawItem);
    if (!isDict(item)) continue;
    for (const method of METHODS) {
      const op = item[method];
      if (!isDict(op)) continue;
      const name = `${method.toUpperCase()} ${path}`;
      put(out, name, [], { type: 'operation', required: false });
      for (const raw of [...(Array.isArray(op.parameters) ? op.parameters : []), ...(Array.isArray(item.parameters) ? item.parameters : [])]) {
        const p = deref(doc, raw);
        if (!isDict(p)) continue;
        if (p.in === 'body') body(`${name} body`, p);
        else put(out, name, [`${String(p.in)}:${String(p.name)}`], { type: jsonType(p.schema ?? p), required: p.required === true, enumValues: enumOf(p.schema ?? p) });
      }
      body(`${name} body`, op.requestBody);
      for (const [code, res] of Object.entries(isDict(op.responses) ? op.responses : {})) body(`${name} ${code}`, res);
    }
  }
}

/** Reads the fields of several values that stand in the same place, such as the items of a list. */
function walkExamples(values: unknown[], keys: string[], out: Fields, depth = 0): void {
  if (depth > MAX_DEPTH) return;
  const kind = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
  const kinds = (vs: unknown[]) => [...new Set(vs.map(kind))].sort();
  const items = values.filter(Array.isArray).flat(1) as unknown[];
  if (items.length > 0) walkExamples(items, [...keys, '[]'], out, depth + 1);
  const dicts = values.filter(isDict);
  for (const key of new Set(dicts.flatMap((d) => Object.keys(d)))) {
    const found = dicts.filter((d) => Object.hasOwn(d, key)).map((d) => d[key]);
    const inner = kinds(found.filter(Array.isArray).flat(1) as unknown[]).join(' | ') || 'any';
    const type = kinds(found).map((k) => (k === 'array' ? `${wrap(inner)}[]` : k)).join(' | ');
    put(out, '', [...keys, key], { type, required: found.length === dicts.length });
    walkExamples(found, [...keys, key], out, depth + 1);
  }
}

const JSON_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
function looksLikeSchema(d: Dict): boolean {
  return typeof d.$schema === 'string' || typeof d.$ref === 'string' || isDict(d.properties) || isDict(d.$defs) || isDict(d.definitions) ||
    ['allOf', 'anyOf', 'oneOf'].some((k) => Array.isArray(d[k])) || (typeof d.type === 'string' && JSON_TYPES.has(d.type));
}

// ---------------------------------------------------------------- TypeScript and GraphQL

function tokenize(source: string, graphql: boolean): string[] {
  const re = graphql
    ? /"""[\s\S]*?(?:"""|$)|"(?:[^"\\\n]|\\.)*"|#[^\n]*|[A-Za-z_]\w*|-?\d+(?:\.\d+)?|\.\.\.|[^\s,]/g
    : /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|[A-Za-z_$][\w$]*|-?\d[\w.]*|=>|\?\.|[^\s]/g;
  return (source.match(re) ?? []).filter((t) => (graphql ? !t.startsWith('#') && !t.startsWith('"') : !t.startsWith('//') && !t.startsWith('/*')));
}

const OPEN = new Set(['{', '(', '[', '<']);
const CLOSE = new Set(['}', ')', ']', '>']);

function literalUnion(parts: string[][]): string[] | undefined {
  const all = parts.map((p) => p.join(''));
  return all.length > 0 && all.every((p) => /^(?:'.*'|".*"|-?\d[\w.]*)$/s.test(p)) ? all.map((p) => p.replace(/^['"]|['"]$/g, '')) : undefined;
}

/** Joins type tokens in one spelling, so that a change of layout is no change of type. */
function typeText(tokens: string[]): string {
  let out = '';
  for (const t of tokens) {
    const glue = out && (/[\w$'"`\])}>]$/.test(out) && /^[\w$'"`{(]/.test(t) && !(t === '(' && /[\w$]$/.test(out)));
    if (t === '|' || t === '&' || t === '=>') out += ` ${t} `;
    else if (t === ',' || t === ';' || t === ':') out += `${t} `;
    else out += glue ? ` ${t}` : t.replace(/^"(.*)"$/, "'$1'");
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function parseTypeScriptSchema(source: string): Fields {
  const out: Fields = new Map();
  const tokens = tokenize(source, false);
  let i = 0;

  /** Reads type tokens up to the end of a member or alias. */
  const readType = (): string[] => {
    const from = i;
    let depth = 0;
    while (i < tokens.length) {
      const t = tokens[i];
      if (depth === 0 && (t === ';' || t === ',' || t === '}')) break;
      if (depth === 0 && i > from && startsMember(i)) break;
      if (OPEN.has(t)) depth++;
      else if (CLOSE.has(t)) depth--;
      i++;
    }
    return tokens.slice(from, i);
  };
  // Without semicolons a new member starts at `name:` or `name?:` after a finished type.
  const startsMember = (at: number): boolean => {
    const prev = tokens[at - 1];
    if (/^(?:[|&:<([{,?]|=>|=|extends|keyof|typeof|readonly|infer|is)$/.test(prev)) return false;
    if (/^(?:export|interface|type|declare|enum)$/.test(tokens[at]) && /^[A-Za-z_$]/.test(tokens[at + 1] ?? '')) return true;
    const n = tokens[at] === 'readonly' ? at + 1 : at;
    if (!/^[\w$'"]/.test(tokens[n])) return false;
    return tokens[n + 1] === ':' || (tokens[n + 1] === '?' && tokens[n + 2] === ':') || (tokens[n + 1] === '(' && /[\w$\]})>'"]$/.test(prev));
  };
  const split = (type: string[]): string[][] => {
    const parts: string[][] = [[]];
    let depth = 0;
    for (const t of type) {
      if (OPEN.has(t)) depth++;
      else if (CLOSE.has(t)) depth--;
      if (t === '|' && depth === 0) parts.push([]);
      else parts[parts.length - 1].push(t);
    }
    return parts.filter((p) => p.length > 0);
  };

  const readBody = (root: string, keys: string[], depth: number) => {
    i++; // {
    while (i < tokens.length && tokens[i] !== '}') {
      if (tokens[i] === ';' || tokens[i] === ',') {
        i++;
        continue;
      }
      while (/^(?:readonly|public|declare)$/.test(tokens[i]) && !/^[:?(]$/.test(tokens[i + 1])) i++;
      let name = tokens[i];
      if (name === '[') {
        // [key: string]: T
        const from = i;
        while (i < tokens.length && tokens[i] !== ']') i++;
        name = `[${typeText(tokens.slice(from + 1, i))}]`;
      }
      i++;
      const optional = tokens[i] === '?';
      if (optional) i++;
      const field = name.replace(/^['"]|['"]$/g, '');
      if (tokens[i] === ':') i++;
      else if (tokens[i] !== '(' && tokens[i] !== '<') continue;
      const start = i;
      if (tokens[i] === '{' && depth < MAX_DEPTH) {
        const save = i;
        const at = [...keys, field];
        put(out, root, at, { type: 'object', required: !optional });
        readBody(root, at, depth + 1);
        const rest = /^[[|&]$/.test(tokens[i] ?? '') ? readType() : [];
        if (rest.join('') === '[]') {
          for (const [p, f] of [...out]) if (f.root === root && f.keys.length > at.length && at.every((k, n) => f.keys[n] === k)) {
            out.delete(p);
            put(out, root, [...at, '[]', ...f.keys.slice(at.length)], f);
          }
          out.get(root ? `${root}.${at.join('.')}` : at.join('.'))!.type = 'object[]';
        } else if (rest.length > 0) out.get(root ? `${root}.${at.join('.')}` : at.join('.'))!.type = typeText(tokens.slice(save, i));
        continue;
      }
      const type = readType();
      if (i === start) i++;
      put(out, root, [...keys, field], { type: typeText(type), required: !optional, enumValues: literalUnion(split(type)) });
    }
    i++; // }
  };

  while (i < tokens.length) {
    const t = tokens[i];
    const name = tokens[i + 1];
    if ((t === 'interface' || t === 'type') && /^[A-Za-z_$]/.test(name ?? '')) {
      i += 2;
      let depth = 0;
      while (i < tokens.length && !(depth === 0 && (tokens[i] === '{' || tokens[i] === '=' || tokens[i] === ';'))) {
        if (tokens[i] === '<') depth++;
        else if (tokens[i] === '>') depth--;
        i++;
      }
      if (t === 'type' && tokens[i] === '=') {
        i++;
        const at = i;
        if (tokens[i] === '|') i++;
        const type = readType();
        const values = literalUnion(split(type));
        put(out, name, [], { type: type[0] === '{' ? 'object' : typeText(type), required: false, enumValues: values });
        // Object literals of an alias, also as parts of an intersection.
        const end = i;
        let d = 0;
        for (i = at; i < end; ) {
          if (tokens[i] === '{' && d === 0) readBody(name, [], 0);
          else {
            if (OPEN.has(tokens[i])) d++;
            else if (CLOSE.has(tokens[i])) d--;
            i++;
          }
        }
        i = end;
      } else if (tokens[i] === '{') {
        put(out, name, [], { type: 'object', required: false });
        readBody(name, [], 0);
      }
    } else if (t === 'enum' && tokens[i + 2] === '{') {
      const values: string[] = [];
      i += 3;
      let key = '';
      while (i < tokens.length && tokens[i] !== '}') {
        if (tokens[i] === '=') values[values.length - 1] = `${key} = ${tokens[i + 1]}`;
        else if (tokens[i] !== ',' && tokens[i - 1] !== '=') values.push((key = tokens[i]));
        i++;
      }
      put(out, name, [], { type: 'enum', required: false, enumValues: values });
    } else i++;
  }
  // Bare members without a surrounding type.
  if (out.size === 0 && tokens.length > 2 && startsMember(0)) {
    i = -1;
    tokens.push('}');
    readBody('', [], 0);
  }
  return out;
}

export function parseGraphqlSchema(source: string): Fields {
  const out: Fields = new Map();
  const t = tokenize(source, true);
  let i = 0;
  const skipBalanced = () => {
    let depth = 0;
    do {
      if (OPEN.has(t[i])) depth++;
      else if (CLOSE.has(t[i])) depth--;
      i++;
    } while (i < t.length && depth > 0);
  };
  const skipDirectives = () => {
    while (t[i] === '@') {
      i += 2;
      if (t[i] === '(') skipBalanced();
    }
  };
  const readType = () => {
    let text = '';
    while (t[i] === '[') text += t[i++];
    text += t[i++] ?? '';
    while (t[i] === '!' || t[i] === ']') text += t[i++];
    return text;
  };
  const readInput = (root: string, keys: string[]) => {
    const name = t[i++];
    i++; // :
    const type = readType();
    let hasDefault = false;
    if (t[i] === '=') {
      hasDefault = true;
      i++;
      if (OPEN.has(t[i])) skipBalanced();
      else i++;
    }
    skipDirectives();
    put(out, root, [...keys, name], { type: type.replace(/!$/, ''), required: type.endsWith('!') && !hasDefault });
  };
  while (i < t.length) {
    const kind = t[i];
    const name = t[i + 1];
    if (!['type', 'interface', 'input', 'enum', 'union', 'scalar'].includes(kind) || !/^[A-Za-z_]/.test(name ?? '')) {
      if (OPEN.has(kind)) skipBalanced();
      else i++;
      continue;
    }
    i += 2;
    put(out, name, [], { type: kind, required: false });
    if (kind === 'union') {
      const members: string[] = [];
      skipDirectives();
      if (t[i] === '=') do i++, t[i] === '|' && i++, members.push(t[i++]); while (t[i] === '|');
      out.get(name)!.enumValues = members;
      continue;
    }
    while (i < t.length && t[i] !== '{' && !['type', 'interface', 'input', 'enum', 'union', 'scalar', 'extend', 'schema', 'directive'].includes(t[i])) {
      if (t[i] === '@') skipDirectives();
      else i++;
    }
    if (t[i] !== '{') continue;
    i++;
    const values: string[] = [];
    while (i < t.length && t[i] !== '}') {
      const before = i;
      if (kind === 'enum') {
        values.push(t[i++]);
        skipDirectives();
      } else if (kind === 'input') readInput(name, []);
      else {
        const field = t[i++];
        const args = i;
        if (t[i] === '(') skipBalanced();
        const after = i;
        if (t[i] === ':') {
          i++;
          const type = readType();
          skipDirectives();
          put(out, name, [field], { type: type.replace(/!$/, ''), required: type.endsWith('!'), outputOnly: true });
          const end = i;
          if (after > args) for (i = args + 1; i < after - 1; ) readInput(name, [field, '(args)']);
          i = end;
        }
      }
      if (i === before) i++;
    }
    i++;
    if (kind === 'enum') out.get(name)!.enumValues = [...(out.get(name)!.enumValues ?? []), ...values];
  }
  return out;
}

export function parseSchemaInput(raw: string): { format: SchemaFormat; fields: Fields; error?: string } {
  const text = raw.trim();
  const fields: Fields = new Map();
  if (!text) return { format: 'json-schema', fields, error: 'is empty' };
  const isYaml = /^(?:openapi|swagger|\$schema|type|properties|components)\s*:\s/m.test(text) && !/^\s*(?:export\s+)?(?:interface|type|enum|input)\s+\w/m.test(text);
  if (/^[{[]/.test(text) || isYaml) {
    let doc: unknown;
    try {
      if (/^[{[]/.test(text)) doc = JSON.parse(text);
      else {
        const y = parseDocument(text, { merge: true, logLevel: 'silent' });
        if (y.errors.length > 0) throw y.errors[0];
        doc = y.toJS({ maxAliasCount: 100 });
      }
    } catch (e) {
      return { format: 'json-schema', fields, error: `is not valid ${isYaml ? 'YAML' : 'JSON'}: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}` };
    }
    if (isDict(doc) && (doc.openapi || doc.swagger || isDict(doc.components) || isDict(doc.paths) || isDict(doc.webhooks))) {
      walkOpenApi(doc, fields);
      return { format: 'openapi', fields, error: fields.size === 0 ? 'has no paths and no schemas' : undefined };
    }
    if (isDict(doc) && looksLikeSchema(doc)) {
      put(fields, '', ['(root)'], { type: jsonType(doc), required: false, enumValues: enumOf(doc) });
      walkJsonSchema(doc, '', [], fields);
      for (const defs of [doc.$defs, doc.definitions]) if (isDict(defs)) for (const [name, d] of Object.entries(defs)) namedSchema(name, d, fields);
      return { format: 'json-schema', fields };
    }
    walkExamples([doc], [], fields);
    return { format: 'json-example', fields, error: fields.size === 0 ? 'has no fields' : undefined };
  }
  const graphql = !/\binterface\s+\w+[^{]*\{[^}]*;|\btype\s+\w+(?:<[^>]*>)?\s*=|\bexport\b/.test(text) && /\b(?:type|input|interface|enum|union|scalar)\s+[A-Za-z_]\w*/.test(text) && (/\b(?:type|input|union|scalar)\s+\w+[^={]*[{=]/.test(text) || /^enum\s/m.test(text));
  const parsed = graphql ? parseGraphqlSchema(text) : parseTypeScriptSchema(text);
  return { format: graphql ? 'graphql' : 'typescript', fields: parsed, error: parsed.size === 0 ? 'holds no type that could be read (OpenAPI, JSON Schema, JSON, TypeScript interfaces or GraphQL)' : undefined };
}

// ---------------------------------------------------------------- Adapter

const ADAPTER_HELPERS = `type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
/** Calls fn for every object at the given path; '[]' walks a list, '*' every value. */
function each(value: unknown, path: string[], fn: (o: Obj) => void): void {
  if (path.length === 0) return void (isObj(value) && fn(value));
  const [key, ...rest] = path;
  if (key === '[]') return void (Array.isArray(value) && value.forEach((v) => each(v, rest, fn)));
  if (!isObj(value)) return;
  if (key === '*') Object.values(value).forEach((v) => each(v, rest, fn));
  else each(value[key], rest, fn);
}
function toNumber(v: unknown, name: string): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new TypeError(name + ' is not a number: ' + JSON.stringify(v));
  return n;
}
function toText(v: unknown, name: string): string {
  if (typeof v === 'object' || v === undefined) throw new TypeError(name + ' has no plain text form');
  return String(v);
}`;

const baseType = (t: string) => t.replace(/\([\w-]+\)/g, '').trim().toLowerCase();
const isNumber = (t: string) => ['number', 'integer', 'int', 'float'].includes(baseType(t));
const isText = (t: string) => ['string', 'id'].includes(baseType(t));

/**
 * Writes a function per root type that turns old payloads into new ones. Only
 * steps that follow from the schemas are written: a value that nobody can know
 * makes the function throw, and conversions without a rule stay as comments.
 */
export function generateMigrationAdapter(report: SchemaDriftReport, fields: Fields = report.fields ?? new Map()): string {
  const byRoot = new Map<string, string[]>();
  for (const item of report.items) {
    const f = fields.get(item.path);
    if (!f || f.outputOnly) continue;
    const steps = byRoot.get(f.root) ?? [];
    byRoot.set(f.root, steps);
    if (f.keys.length === 0 || f.keys.some((k) => /^\((?:root|args|option \d+|item \d+|names like .*)\)$/s.test(k) || /^(?:query|path|header|cookie|formData):/.test(k))) {
      steps.push(`  // By hand: ${item.reason.replace(/[\r\n]+/g, ' ')}`);
      continue;
    }
    const parent = f.keys.slice(0, -1);
    const leaf = JSON.stringify(f.keys[f.keys.length - 1]);
    const o = parent.length > 0 ? 'o' : 'out';
    const cell = `${o}[${leaf}]`;
    const name = JSON.stringify(item.path);
    let step: string;
    if (f.keys[f.keys.length - 1] === '[]') step = '';
    else if (item.kind === 'removed') step = `delete ${cell}; // removed in v2`;
    else if ((item.kind === 'added' && f.required) || (item.kind === 'required-changed' && item.after === 'required')) {
      step = f.defaultValue !== undefined
        ? `if (${cell} === undefined) ${cell} = ${JSON.stringify(f.defaultValue)}; // default of the new schema`
        : `if (${cell} === undefined) throw new Error(${name} + ' is required in v2: decide its value here');`;
    } else if (item.kind === 'type-changed' && isText(item.after ?? '') && (isNumber(item.before ?? '') || baseType(item.before ?? '') === 'boolean')) step = `if (${cell} !== undefined) ${cell} = toText(${cell}, ${name});`;
    else if (item.kind === 'type-changed' && isNumber(item.after ?? '') && isText(item.before ?? '')) step = `if (${cell} !== undefined) ${cell} = toNumber(${cell}, ${name});`;
    else step = '';
    if (item.severity === 'additive' && !step) continue;
    if (!step) steps.push(`  // By hand: ${item.reason.replace(/[\r\n]+/g, ' ')}`);
    else if (parent.length === 0) steps.push(`  ${step}`);
    else steps.push(`  each(out, ${JSON.stringify(parent)}, (o) => {`, `    ${step}`, '  });');
  }
  const lines = ['// Written by diffcanvas from the two schemas. Read it before use.', ADAPTER_HELPERS];
  const used = new Set<string>();
  const roots = byRoot.size > 0 ? [...byRoot] : [['', []] as [string, string[]]];
  for (const [root, steps] of roots) {
    const base = roots.length === 1 ? 'Payload' : root.replace(/[^A-Za-z0-9_$]+/g, '_').replace(/^_+|_+$/g, '') || 'Payload';
    let fn = `migrate${base[0].toUpperCase()}${base.slice(1)}V1ToV2`;
    while (used.has(fn)) fn += '_';
    used.add(fn);
    lines.push('', ...(root ? [`/** ${root.replace(/\*\//g, '* /')} */`] : []), `export function ${fn}(input: Obj): Obj {`, '  const out = structuredClone(input);', ...steps, '  return out;', '}');
  }
  return lines.join('\n');
}

/** Members of a top-level union: "a | (b | c)[]" gives "a" and "(b | c)[]". */
function unionParts(type: string): string[] {
  const parts = [''];
  let depth = 0;
  for (const c of type) {
    if (OPEN.has(c)) depth++;
    else if (CLOSE.has(c)) depth--;
    if (c === '|' && depth === 0) parts.push('');
    else parts[parts.length - 1] += c;
  }
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Every value of type `a` is also valid for type `b`. */
function isWidening(a: string, b: string): boolean {
  const to = new Set(unionParts(b));
  return b === 'any' || unionParts(a).every((p) => to.has(p) || (p === 'integer' && to.has('number')) || (p.startsWith('Record<') && to.has('object')));
}

export function compareSchemas(beforeRaw: string, afterRaw: string): SchemaDriftReport {
  const before = parseSchemaInput(beforeRaw);
  const after = parseSchemaInput(afterRaw);
  const items: SchemaDriftItem[] = [];
  const error = [before.error && `The first schema ${before.error}.`, after.error && `The second schema ${after.error}.`].filter(Boolean).join(' ') || undefined;
  if (error) {
    return { format: after.error ? before.format : after.format, beforeCount: before.fields.size, afterCount: after.fields.size, items, counts: { breaking: 0, warning: 0, additive: 0 }, riskScore: 0, checklist: [], error };
  }
  // A type that is gone or new is one change, not one per field.
  const inMissingRoot = (f: SchemaField, other: Fields) => f.root !== '' && f.keys.length > 0 && !other.has(f.root);
  const inMissingParent = (f: SchemaField, other: Fields, own: Fields) => {
    const at = f.path.replace(/(?:\.[^.[\]]+|\[\])$/, '');
    return at !== f.path && at !== f.root && own.has(at) && !other.has(at);
  };

  for (const [path, bf] of before.fields) {
    const af = after.fields.get(path);
    if (!af) {
      if (inMissingRoot(bf, after.fields) || inMissingParent(bf, after.fields, before.fields)) continue;
      items.push({
        id: `removed:${path}`,
        path,
        severity: 'breaking',
        kind: 'removed',
        before: bf.keys.length ? `${bf.type}${bf.required ? ' (required)' : ' (optional)'}` : bf.type,
        after: 'removed',
        reason: `"${path}" was removed`,
        migrationAction: `Deprecate and dual-read "${path}" or bump major API version before removal.`,
      });
      continue;
    }

    if (bf.type !== af.type && !(bf.enumValues && af.enumValues)) {
      const widened = isWidening(bf.type, af.type);
      items.push({
        id: `type-changed:${path}`,
        path,
        severity: widened ? 'warning' : 'breaking',
        kind: 'type-changed',
        before: bf.type,
        after: af.type,
        reason: widened
          ? `Field "${path}" type widened from ${bf.type} to ${af.type}`
          : `Incompatible type change on "${path}": ${bf.type} → ${af.type}`,
        migrationAction: widened
          ? `Verify downstream consumers handle union branches of "${path}" (${af.type}).`
          : `Add coercion adapter or versioned field for "${path}" (${bf.type} → ${af.type}).`,
      });
    }

    if (!bf.required && af.required && !af.outputOnly) {
      items.push({
        id: `required-changed:${path}`,
        path,
        severity: 'breaking',
        kind: 'required-changed',
        before: 'optional',
        after: 'required',
        reason: `Optional field "${path}" became required`,
        migrationAction: `Backfill default value for "${path}" on existing clients before enforcing required validation.`,
      });
    } else if (bf.required && !af.required && af.outputOnly) {
      items.push({
        id: `required-changed:${path}`,
        path,
        severity: 'breaking',
        kind: 'required-changed',
        before: 'non-null',
        after: 'nullable',
        reason: `"${path}" can now be null for readers`,
        migrationAction: `Handle null when reading "${path}" before the server changes.`,
      });
    } else if (bf.required && !af.required) {
      items.push({
        id: `required-changed:${path}`,
        path,
        severity: 'warning',
        kind: 'required-changed',
        before: 'required',
        after: 'optional',
        reason: `Required field "${path}" relaxed to optional`,
        migrationAction: `Add null/undefined guard when reading "${path}" in response consumers.`,
      });
    }

    if (bf.enumValues && af.enumValues) {
      const removedVals = bf.enumValues.filter((v) => !af.enumValues!.includes(v));
      const addedVals = af.enumValues.filter((v) => !bf.enumValues!.includes(v));
      if (removedVals.length > 0) {
        items.push({
          id: `enum-changed:${path}`,
          path,
          severity: 'breaking',
          kind: 'enum-changed',
          before: bf.enumValues.join(' | '),
          after: af.enumValues.join(' | '),
          reason: `Removed enum value(s) on "${path}": ${removedVals.join(', ')}`,
          migrationAction: `Migrate stored records using [${removedVals.join(', ')}] before removing enum members.`,
        });
      } else if (addedVals.length > 0) {
        items.push({
          id: `enum-changed:${path}`,
          path,
          severity: 'warning',
          kind: 'enum-changed',
          before: bf.enumValues.join(' | '),
          after: af.enumValues.join(' | '),
          reason: `Added enum value(s) on "${path}": ${addedVals.join(', ')}`,
          migrationAction: `Ensure exhaustive switch statements handle new enum value(s): ${addedVals.join(', ')}.`,
        });
      }
    } else if (!bf.enumValues && af.enumValues && bf.type === af.type) {
      items.push({
        id: `enum-changed:${path}`,
        path,
        severity: 'breaking',
        kind: 'enum-changed',
        before: 'any value',
        after: af.enumValues.join(' | '),
        reason: `"${path}" now accepts only listed values`,
        migrationAction: `Check stored values of "${path}" against the list.`,
      });
    } else if (bf.enumValues && !af.enumValues && bf.type === af.type) {
      items.push({
        id: `enum-changed:${path}`,
        path,
        severity: 'warning',
        kind: 'enum-changed',
        before: bf.enumValues.join(' | '),
        after: 'any value',
        reason: `"${path}" is no longer limited to listed values`,
        migrationAction: `Make readers of "${path}" accept values they do not know.`,
      });
    }
  }

  for (const [path, af] of after.fields) {
    if (!before.fields.has(path)) {
      if (inMissingRoot(af, before.fields) || inMissingParent(af, before.fields, after.fields)) continue;
      // The body of an operation that is new itself breaks nobody.
      const operation = af.keys.length === 0 ? /^(.*) (?:body|\d\d\d|\dXX|default)(?: \([^)]*\))?$/.exec(path)?.[1] : undefined;
      const isNewOperation = operation !== undefined && !before.fields.has(operation);
      const breaking = af.required && !af.outputOnly && af.defaultValue === undefined && !isNewOperation;
      items.push({
        id: `added:${path}`,
        path,
        severity: breaking ? 'breaking' : 'additive',
        kind: 'added',
        before: 'absent',
        after: af.keys.length ? `${af.type}${af.required ? ' (required)' : ' (optional)'}` : af.type,
        reason: breaking
          ? `New required field "${path}" breaks older producers`
          : `"${path}" was added`,
        migrationAction: breaking
          ? `Make "${path}" optional with server default until all clients upgrade.`
          : `Document "${path}" in the changelog.`,
      });
    }
  }

  const order = { breaking: 0, warning: 1, additive: 2 };
  items.sort((a, b) => order[a.severity] - order[b.severity] || a.path.localeCompare(b.path));

  const counts = {
    breaking: items.filter((i) => i.severity === 'breaking').length,
    warning: items.filter((i) => i.severity === 'warning').length,
    additive: items.filter((i) => i.severity === 'additive').length,
  };
  const riskScore = Math.min(100, counts.breaking * 28 + counts.warning * 10 + counts.additive * 2);

  return {
    fields: new Map([...before.fields, ...after.fields]),
    format: after.format,
    beforeCount: before.fields.size,
    afterCount: after.fields.size,
    items,
    counts,
    riskScore,
    checklist: items.map((i) => ({
      id: i.id,
      severity: i.severity,
      text: i.migrationAction,
      path: i.path,
    })),
  };
}

export function formatDriftMarkdown(report: SchemaDriftReport, presetName: string): string {
  if (report.error) return `# Schema Drift Report: ${presetName}\n\nNot compared. ${report.error}\n`;
  const code = (t: string) => t.replace(/[`\r\n]+/g, ' ');
  const lines = [
    `# Schema Drift Report: ${presetName}`,
    `- Format: \`${report.format}\` | Risk score: **${report.riskScore}/100**`,
    `- Summary: **${report.counts.breaking} breaking**, **${report.counts.warning} warning**, **${report.counts.additive} additive**`,
    '',
    '## Detected Drift',
    ...report.items.map(
      (i) => `- **[${i.severity.toUpperCase()}]** \`${code(i.path)}\`: ${i.reason} (\`${code(i.before ?? '')}\` → \`${code(i.after ?? '')}\`)`,
    ),
    '',
    '## Migration Checklist',
    ...report.checklist.map((c) => `- [ ] (${c.severity.toUpperCase()}) \`${code(c.path)}\`: ${c.text}`),
  ];
  return lines.join('\n') + '\n';
}

export const SCHEMA_DRIFT_PRESETS = [
  {
    id: 'openapi-billing',
    name: 'Billing API OpenAPI Drift',
    before: JSON.stringify(
      {
        openapi: '3.1.0',
        components: {
          schemas: {
            CreateInvoiceRequest: {
              type: 'object',
              required: ['customerId', 'amountCents', 'currency'],
              properties: {
                customerId: { type: 'string' },
                amountCents: { type: 'integer' },
                currency: { type: 'string', enum: ['USD', 'EUR', 'KRW'] },
                legacyPlanCode: { type: 'string' },
                taxExempt: { type: 'boolean' },
              },
            },
          },
        },
      },
      null,
      2,
    ),
    after: JSON.stringify(
      {
        openapi: '3.1.0',
        components: {
          schemas: {
            CreateInvoiceRequest: {
              type: 'object',
              required: ['customerId', 'amountCents', 'currency', 'idempotencyKey'],
              properties: {
                customerId: { type: 'string' },
                amountCents: { type: 'string' },
                currency: { type: 'string', enum: ['USD', 'EUR', 'JPY'] },
                idempotencyKey: { type: 'string' },
                taxExempt: { type: 'boolean' },
                metadata: { type: 'object' },
              },
            },
          },
        },
      },
      null,
      2,
    ),
  },
  {
    id: 'ts-session',
    name: 'Auth Session TS Contract',
    before: `export interface SessionClaims {
  sub: string;
  orgId: string;
  role: 'admin' | 'member';
  exp: number;
  deviceId?: string;
}`,
    after: `export interface SessionClaims {
  sub: string;
  orgId: string;
  roles: string[];
  keyId: string;
  exp: number;
  deviceId: string;
  amr?: string[];
}`,
  },
  {
    id: 'json-webhook',
    name: 'Webhook Payload JSON Schema',
    before: JSON.stringify(
      {
        type: 'object',
        required: ['eventId', 'type', 'createdAt'],
        properties: {
          eventId: { type: 'string' },
          type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
          createdAt: { type: 'integer' },
          retryCount: { type: 'integer' },
        },
      },
      null,
      2,
    ),
    after: JSON.stringify(
      {
        type: 'object',
        required: ['eventId', 'type', 'createdAt'],
        properties: {
          eventId: { type: 'string' },
          type: { type: 'string', enum: ['payment.succeeded', 'payment.failed', 'payment.refunded'] },
          createdAt: { type: 'string' },
          retryCount: { type: 'integer' },
          signatureVersion: { type: 'string' },
        },
      },
      null,
      2,
    ),
  },
] as const;
