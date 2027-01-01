/**
 * Input and request checks for the local diffcanvas server.
 *
 * The server shells out to `git diff <range>` with a range taken from the query
 * string. Without validation a value such as `--output=/some/file` is parsed by
 * git as an option and overwrites an arbitrary file, and any website can trigger
 * that with a plain GET (e.g. an <img> tag). Requests are also restricted to
 * loopback Host headers (DNS rebinding) and same-origin callers.
 */

const MAX_RANGE_LENGTH = 256;
// Everything git allows in a branch name ("feat/#12-x", "기능"), plus "~", "^" and "@{1}". Never a leading "-".
const GIT_RANGE_RE = /^(?!-)[^\s\p{Cc}\p{Cf}:?*[\\]+$/u;

/** True for revision/range strings like `main`, `HEAD~3`, `main..feature/x`, `v1.2.0...HEAD`. */
export function isSafeGitRange(range: string): boolean {
  if (range.length === 0 || range.length > MAX_RANGE_LENGTH) return false;
  if (!GIT_RANGE_RE.test(range)) return false;
  return !/^\.+$/.test(range);
}

export interface LocalApiRequestInfo {
  host?: string;
  origin?: string;
}

export interface LocalApiGuardResult {
  ok: boolean;
  status: number;
  reason?: string;
}

const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]'] as const;

export function checkLocalApiRequest(req: LocalApiRequestInfo, port: number): LocalApiGuardResult {
  const allowedHosts = LOOPBACK_HOSTNAMES.map((h) => `${h}:${port}`);
  const host = (req.host ?? '').trim().toLowerCase();
  if (!allowedHosts.includes(host)) {
    return { ok: false, status: 403, reason: 'Host header must be a loopback address on the diffcanvas port' };
  }
  if (req.origin !== undefined && req.origin !== '') {
    const allowedOrigins = allowedHosts.map((h) => `http://${h}`);
    if (!allowedOrigins.includes(req.origin.trim().toLowerCase())) {
      return { ok: false, status: 403, reason: 'Cross-origin requests to the diffcanvas API are not allowed' };
    }
  }
  return { ok: true, status: 200 };
}
