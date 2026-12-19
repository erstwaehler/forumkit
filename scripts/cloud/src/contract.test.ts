import { describe, expect, test } from 'bun:test';
import {
  ARCHIVE_PREFIX,
  assetsIntact,
  changedSince,
  ExitCode,
  errorEnvelope,
  exitKindFor,
  interpretO11yResult,
  LIFECYCLE_CONTRACT,
  MANIFEST_VERSION,
  manifestKey,
  nestedFreezeArgs,
  okEnvelope,
  parseEnvelope,
  parseManifestForCloud,
} from './contract';
import { canonicalJson, sha256 } from './json-store';
import { CloudError, fail } from './types';

// Shared vectors: FK-003C's tests should assert the same values.
describe('lifecycle contract v1 vectors', () => {
  test('version strings and exit codes are stable', () => {
    expect(LIFECYCLE_CONTRACT).toBe('forumkit-lifecycle/v1');
    expect(MANIFEST_VERSION).toBe('forumkit-observability-backup/v1');
    expect(ExitCode).toEqual({
      ok: 0,
      unexpected: 1,
      usage: 2,
      precondition: 3,
      lock: 4,
      integrity: 5,
      approval: 6,
      recoveryRequired: 7,
      timeout: 9,
    });
  });

  test('canonical JSON sorts keys recursively without whitespace', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 'x' }] })).toBe('{"a":[{"c":"x","d":2}],"b":1}');
  });

  test('archive keys', () => {
    expect(manifestKey('dev', 'b-1')).toBe('forumkit-o11y/dev/manifests/b-1.json');
  });
});

describe('envelopes and exit codes', () => {
  test('lock errors exit 4, approval 6, usage 2, unknown 1', () => {
    expect(errorEnvelope(fail('fenced', 'x')).exitCode).toBe(4);
    expect(errorEnvelope(fail('lock-held', 'x')).exitCode).toBe(4);
    expect(errorEnvelope(fail('approval-required', 'x')).exitCode).toBe(6);
    expect(errorEnvelope(fail('usage', 'x')).exitCode).toBe(2);
    expect(errorEnvelope(fail('stale-lock-unproven', 'x')).exitCode).toBe(3);
    expect(exitKindFor('aws-failed')).toBe('unexpected');
  });

  test('envelope round trip uses the last non-empty line', () => {
    const out = `log line\n${okEnvelope({ fencing_generation: 3 })}\n\n`;
    expect(parseEnvelope(out)).toEqual({
      contract: LIFECYCLE_CONTRACT,
      ok: true,
      result: { fencing_generation: 3 },
    });
  });

  test('an envelope without the contract version is rejected', () => {
    expect(parseEnvelope('{"ok":true,"result":{}}')).toBeNull();
  });
});

function o11yError(kind: keyof typeof ExitCode, code = 'x') {
  return JSON.stringify({
    contract: LIFECYCLE_CONTRACT,
    ok: false,
    error: { kind, code, message: 'm' },
  });
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as CloudError).code;
  }
  return 'no-error';
}

describe('interpreting FK-003C results', () => {
  test('success needs exit 0 and ok:true', () => {
    expect(interpretO11yResult(0, okEnvelope({ backup_id: 'b' }))).toEqual({ backup_id: 'b' });
  });

  test.each([
    [3, 'precondition', 'o11y-rejected'],
    [4, 'lock', 'fenced'],
    [5, 'integrity', 'o11y-failed'],
    [6, 'approval', 'approval-required'],
    [7, 'recoveryRequired', 'o11y-recovery-required'],
    [9, 'timeout', 'o11y-timeout'],
    [1, 'unexpected', 'o11y-failed'],
  ] as const)('exit %d (%s) maps to %s', (exit, kind, code) => {
    expect(codeOf(() => interpretO11yResult(exit, o11yError(kind)))).toBe(code);
  });

  test('disagreement between exit code and envelope fails closed', () => {
    expect(codeOf(() => interpretO11yResult(0, o11yError('lock')))).toBe('contract-violation');
    expect(codeOf(() => interpretO11yResult(5, okEnvelope({})))).toBe('contract-violation');
    expect(codeOf(() => interpretO11yResult(4, o11yError('integrity')))).toBe('contract-violation');
    expect(codeOf(() => interpretO11yResult(0, 'not json'))).toBe('contract-violation');
    expect(codeOf(() => interpretO11yResult(137, ''))).toBe('contract-violation');
  });

  test('errors are CloudErrors', () => {
    try {
      interpretO11yResult(4, o11yError('lock'));
    } catch (error) {
      expect(error).toBeInstanceOf(CloudError);
    }
  });
});

function manifest(overrides: Record<string, unknown> = {}) {
  const asset = (name: string) => ({
    key: `${ARCHIVE_PREFIX}/dev/assets/op-1/${name}.tar.gz-abc`,
    version_id: `v-${name}`,
    size: 10,
    sha256: 'abc',
  });
  const body: Record<string, unknown> = {
    manifest_version: MANIFEST_VERSION,
    environment: 'dev',
    backup_id: 'b-1',
    operation_id: 'op-1',
    kind: 'freeze',
    created_at: '2026-12-19T10:00:00.000Z',
    completed_at: '2026-12-19T10:05:00.000Z',
    host: {
      instance_id: 'i-0123456789abcdef0',
      volumes: [{ id: 'vol-0123456789abcdef0', role: 'data' }],
    },
    components: {
      prometheus: { archive: asset('prometheus') },
      config: { archive: asset('config') },
    },
    object_inventories: [{ store: 'loki', inventory: asset('loki-inventory') }],
    completion: {
      state: 'complete',
      verified_at: '2026-12-19T10:05:00.000Z',
      all_assets_verified: true,
    },
    ...overrides,
  };
  return JSON.stringify({ ...body, manifest_sha256: sha256(canonicalJson(body)) });
}

describe('manifest checks', () => {
  test('a sealed freeze manifest bound to a host verifies', () => {
    const parsed = parseManifestForCloud(manifest(), 'dev');
    expect(parsed?.verified).toBe(true);
    expect(parsed?.complete).toBe(true);
    expect(parsed?.instanceId).toBe('i-0123456789abcdef0');
    expect(parsed?.assets.length).toBe(3);
  });

  test('tampered content fails the digest', () => {
    const text = manifest().replace('"op-1"', '"op-2"');
    expect(parseManifestForCloud(text, 'dev')?.verified).toBe(false);
  });

  test('other environments and versions are not read at all', () => {
    expect(parseManifestForCloud(manifest(), 'prod')).toBeNull();
    expect(parseManifestForCloud(manifest({ manifest_version: 'v0' }), 'dev')).toBeNull();
    expect(parseManifestForCloud('{', 'dev')).toBeNull();
  });

  test('a manifest without host binding cannot be adopted', () => {
    expect(
      parseManifestForCloud(manifest({ host: { instance_id: null, volumes: [] } }), 'dev')
        ?.verified,
    ).toBe(false);
  });

  test('a backup (not freeze) manifest is not a completed freeze', () => {
    expect(parseManifestForCloud(manifest({ kind: 'backup' }), 'dev')?.complete).toBe(false);
  });

  test('assets outside the environment prefix are rejected', () => {
    const bad = {
      prometheus: { archive: { key: 'forumkit-o11y/prod/x', version_id: 'v', size: 1 } },
    };
    expect(parseManifestForCloud(manifest({ components: bad }), 'dev')?.verified).toBe(false);
  });

  test('asset heads must match version and size', () => {
    const parsed = parseManifestForCloud(manifest(), 'dev');
    if (!parsed) throw new Error('parse failed');
    const heads = new Map<string, { versionId: string; size: number } | null>(
      parsed.assets.map((a) => [`${a.key}#${a.version_id}`, { versionId: a.version_id, size: 10 }]),
    );
    expect(assetsIntact(parsed, heads)).toBe(true);
    const first = parsed.assets[0];
    if (!first) throw new Error('no assets');
    heads.set(`${first.key}#${first.version_id}`, null);
    expect(assetsIntact(parsed, heads)).toBe(false);
  });

  test('a start or reattachment after completion invalidates adoption', () => {
    const done = '2026-12-19T10:05:00.000Z';
    expect(changedSince(done, '2026-12-19T09:00:00.000Z', ['2026-12-19T09:00:01.000Z'])).toBe(
      false,
    );
    expect(changedSince(done, '2026-12-19T11:00:00.000Z', [])).toBe(true);
    expect(changedSince(done, '2026-12-19T09:00:00.000Z', ['2026-12-19T10:06:00.000Z'])).toBe(true);
    expect(changedSince('', null, [])).toBe(true);
  });
});

test('nested freeze passes the full parent handle', () => {
  expect(
    nestedFreezeArgs(
      'prod',
      'op-1-o11y',
      { operation_id: 'op-1', execution_id: 'e-1', fencing_generation: 7 },
      'approvals/prod/op-1/abc.json',
    ),
  ).toEqual([
    'prod',
    'freeze',
    '--operation-id',
    'op-1-o11y',
    '--parent-operation-id',
    'op-1',
    '--parent-execution-id',
    'e-1',
    '--parent-fencing-generation',
    '7',
    '--approval-ref',
    'approvals/prod/op-1/abc.json',
    '--resume-if-in-progress',
  ]);
});
