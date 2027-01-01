import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildStoryboardGraph } from '../core/diffParser.ts';
import { DEMO_UNIFIED_DIFF } from '../core/demoDataset.ts';
import type { StoryboardGraph } from '../core/types.ts';
import { checkLocalApiRequest, isSafeGitRange } from './security.ts';

const execFileAsync = promisify(execFile);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

const HELP = `Usage: diffcanvas [range] [options]

Shows a git diff as a map of changed symbols. Without a range it shows all
uncommitted changes of tracked files. Ranges: main, HEAD~3..HEAD, main...feature

Options:
  --json        print the graph as JSON and exit
  --demo        show a sample diff
  --port <n>    port of the local page (default 4321)
  --no-open     do not open the browser
  --help        show this text
  --version     show the version
`;

function fail(message: string, code: number): never {
  console.error(`diffcanvas: ${message}`);
  process.exit(code);
}

function parseArgs(argv: string[]) {
  const opts = { range: 'working', demo: false, port: 4321, noOpen: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--demo') opts.demo = true;
    else if (arg === '--no-open') opts.noOpen = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (arg === '--version' || arg === '-v') {
      const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
      console.log((JSON.parse(readFileSync(pkg, 'utf8')) as { version: string }).version);
      process.exit(0);
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const raw = arg === '--port' ? argv[++i] ?? '' : arg.slice(7);
      const port = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
      if (port < 1 || port > 65535) fail(`--port must be an integer from 1 to 65535 (got "${raw}")`, 2);
      opts.port = port;
    } else if (arg.startsWith('-')) fail(`unknown option ${arg} (see --help)`, 2);
    else if (opts.range !== 'working') fail('give one range only, such as main..feature', 2);
    else if (!isSafeGitRange(arg)) fail(`not a git range: ${JSON.stringify(arg)}`, 2);
    else opts.range = arg;
  }
  return opts;
}

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    return (await execFileAsync('git', ['--no-optional-locks', ...args], { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;
  } catch (e) {
    const err = e as { code?: string | number; stderr?: string; message: string };
    if (err.code === 'ENOENT') throw new Error('git is not installed');
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('the diff is larger than 64 MB');
    throw new Error((err.stderr || err.message).trim().split('\n')[0]);
  }
}

// The user's git settings must not change the format that the parser reads.
const DIFF_ARGS = ['-c', 'core.quotePath=true', '-c', 'diff.relative=false', '-c', 'diff.submodule=short', '-c', 'diff.interHunkContext=0', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--find-renames', '--unified=5'];

async function loadStoryboard(cwd: string, range: string): Promise<StoryboardGraph> {
  if (range !== 'working') {
    if (!isSafeGitRange(range)) throw new Error(`not a git range: ${JSON.stringify(range)}`);
    // --end-of-options and "--" keep git from reading the range as a flag or a file.
    const raw = await git(cwd, [...DIFF_ARGS, '--end-of-options', range, '--']);
    const graph = buildStoryboardGraph(raw, { title: `Git diff (${range})`, rangeLabel: range });
    if (graph.files.length === 0) graph.notice = `No changes in ${range}.`;
    return graph;
  }
  const hasCommit = await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']).then(() => true, () => false);
  const base = hasCommit ? 'HEAD' : (await git(cwd, ['hash-object', '-t', 'tree', '/dev/null'])).trim();
  const raw = await git(cwd, [...DIFF_ARGS, base, '--']);
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean).length;
  const graph = buildStoryboardGraph(raw, { title: 'Uncommitted changes', rangeLabel: 'working tree' });
  graph.notice = [
    graph.files.length === 0 ? 'No changes in tracked files. Give a range such as HEAD~1..HEAD to see commits.' : '',
    untracked > 0 ? `${untracked} untracked file(s) are not shown; "git add" them to include them.` : '',
  ].filter(Boolean).join(' ') || undefined;
  return graph;
}

function openBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => console.log('diffcanvas: no browser could be opened; open the address yourself.'));
  child.unref();
}

export async function startCli(argv: string[]) {
  const { range, demo, port, noOpen, json } = parseArgs(argv);
  const cwd = process.cwd();
  const load = async (wanted: string) =>
    demo && wanted === range
      ? buildStoryboardGraph(DEMO_UNIFIED_DIFF, { title: 'Keyring Auth & Revocation Refactor', rangeLabel: 'demo:keyring-auth', isDemo: true })
      : loadStoryboard(cwd, wanted);
  if (json) {
    const graph = await load(range).catch((e: Error) => fail(e.message, 1));
    process.stdout.write(`${JSON.stringify(graph, null, 2)}\n`);
    return;
  }

  const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), 'client');
  const sendJson = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    let url: URL;
    let path: string;
    try {
      url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      path = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { error: 'Bad request address' });
    }
    if (path.startsWith('/api/')) {
      const guard = checkLocalApiRequest({ host: req.headers.host, origin: req.headers.origin }, port);
      if (!guard.ok) return sendJson(res, guard.status, { error: guard.reason });
      if (path === '/api/health') return sendJson(res, 200, { ok: true });
      if (path !== '/api/graph') return sendJson(res, 404, { error: 'Unknown API path' });
      const wanted = url.searchParams.get('range') || range;
      if (wanted !== 'working' && !isSafeGitRange(wanted)) return sendJson(res, 400, { error: 'Invalid git range' });
      try {
        return sendJson(res, 200, await load(wanted));
      } catch (e) {
        return sendJson(res, 422, { error: e instanceof Error ? e.message : 'git failed' });
      }
    }
    const target = resolve(clientDir, path === '/' ? 'index.html' : path.replace(/^\/+/, ''));
    const inside = !path.includes('\0') && target.startsWith(clientDir + sep) && existsSync(target) && statSync(target).isFile();
    if (!inside) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return void res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(target)] ?? 'application/octet-stream' });
    res.end(readFileSync(target));
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(`diffcanvas: ${e instanceof Error ? e.message : e}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
      else res.end();
    });
  });
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE') fail(`port ${port} is already in use; choose another with --port`, 1);
    fail(e.message, 1);
  });
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  const listenUrl = `http://127.0.0.1:${port}`;
  console.log(`diffcanvas listening at ${listenUrl} (${demo ? 'sample diff' : range === 'working' ? 'uncommitted changes' : range})`);
  if (!noOpen) openBrowser(listenUrl);
}
