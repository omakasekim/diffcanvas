import { describe, expect, it } from 'vitest';
import { checkLocalApiRequest, isSafeGitRange } from '../src/cli/security.ts';

describe('git range validation', () => {
  it('accepts ordinary revisions and ranges', () => {
    for (const r of ['main', 'HEAD~3', 'HEAD^', 'main..feature/x', 'origin/main...HEAD', 'v1.2.0..v1.3.0', 'a1b2c3d', 'HEAD@{1}']) {
      expect(isSafeGitRange(r), r).toBe(true);
    }
  });

  it('rejects option-looking and malformed values that git would treat as flags', () => {
    for (const r of ['--output=/tmp/x', '-o/tmp/x', '--ext-diff', 'main --output=/tmp/x', 'main\n--output', '', '..', 'a'.repeat(300)]) {
      expect(isSafeGitRange(r), JSON.stringify(r)).toBe(false);
    }
  });
});

describe('local API request guard', () => {
  it('allows same-origin requests on the diffcanvas port', () => {
    expect(checkLocalApiRequest({ host: '127.0.0.1:4321' }, 4321).ok).toBe(true);
    expect(checkLocalApiRequest({ host: 'localhost:4321', origin: 'http://localhost:4321' }, 4321).ok).toBe(true);
  });

  it('rejects DNS-rebinding hosts and cross-origin callers', () => {
    expect(checkLocalApiRequest({ host: 'evil.example:4321' }, 4321).ok).toBe(false);
    expect(checkLocalApiRequest({ host: '127.0.0.1:4321', origin: 'https://evil.example' }, 4321).ok).toBe(false);
    expect(checkLocalApiRequest({}, 4321).ok).toBe(false);
  });
});
