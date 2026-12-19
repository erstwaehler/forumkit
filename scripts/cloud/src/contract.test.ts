import { describe, expect, test } from 'bun:test';
import {
  assetsIntact,
  changedSince,
  controllerFreezeArgs,
  ExitCode,
  errorEnvelope,
  exitKindFor,
  interpretControllerResult,
  LIFECYCLE_CONTRACT,
  MANIFEST_VERSION,
  manifestKey,
  okEnvelope,
  parseEnvelope,
  parseManifestForCloud,
} from './contract';
import { canonicalJson } from './json-store';
import { sealedManifest } from './testing/manifest-fixture';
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

// Recorded from FK-003C's scripts/o11y/controller (branch feat/observability-runtime-recovery, 6bd2780).
const REAL_INSPECT_DEV =
  '{"host":"absent","instanceId":null,"volumeIds":[],"dataVolumeState":"empty","telemetryObjects":0,"manifests":[],"inProgressFreeze":null,"startedSinceLatestManifest":true}\n';
const REAL_PROD_PENDING =
  '{"error":"prod_execution_pending","kind":"precondition","message":"production execution of the observability controller is not enabled in FK-003C"}\n';

const controllerError = (kind: keyof typeof ExitCode, code = 'x') =>
  `${JSON.stringify({ error: code, kind, message: 'm' })}\n`;

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as CloudError).code;
  }
  return 'no-error';
}

describe('interpreting FK-003C controller results', () => {
  test('success returns the single JSON document on stdout', () => {
    expect(interpretControllerResult(0, REAL_INSPECT_DEV, '')).toMatchObject({
      host: 'absent',
      inProgressFreeze: null,
    });
    expect(interpretControllerResult(0, 'log\n{"verified":true,"reason":"ok"}\n', 'x')).toEqual({
      verified: true,
      reason: 'ok',
    });
  });

  test('production pending (exit 3) is reported as unavailable, not as a rejection', () => {
    expect(codeOf(() => interpretControllerResult(3, '', REAL_PROD_PENDING))).toBe(
      'o11y-unavailable',
    );
    // Any other precondition refusal stays a rejection.
    expect(
      codeOf(() =>
        interpretControllerResult(3, '', controllerError('precondition', 'state_exists')),
      ),
    ).toBe('o11y-rejected');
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
    expect(codeOf(() => interpretControllerResult(exit, '', controllerError(kind)))).toBe(code);
  });

  test('anything that disagrees or is missing fails closed as a contract violation', () => {
    // exit 0 with no document, or with garbage
    expect(codeOf(() => interpretControllerResult(0, '', ''))).toBe('contract-violation');
    expect(codeOf(() => interpretControllerResult(0, 'not json', ''))).toBe('contract-violation');
    // exit code and error kind disagree
    expect(codeOf(() => interpretControllerResult(4, '', controllerError('integrity')))).toBe(
      'contract-violation',
    );
    // shell, SSM or runtime failures that print no error document
    expect(codeOf(() => interpretControllerResult(127, '', 'bun: not found\n'))).toBe(
      'contract-violation',
    );
    expect(codeOf(() => interpretControllerResult(255, '', ''))).toBe('contract-violation');
    // a kind that is not in the table
    expect(codeOf(() => interpretControllerResult(3, '', '{"error":"x","kind":"nope"}\n'))).toBe(
      'contract-violation',
    );
  });

  test('errors are CloudErrors and truncate long messages', () => {
    try {
      interpretControllerResult(
        4,
        '',
        `${JSON.stringify({ error: 'fenced', kind: 'lock', message: 'z'.repeat(1000) })}\n`,
      );
    } catch (error) {
      expect(error).toBeInstanceOf(CloudError);
      expect((error as CloudError).message.length).toBeLessThan(400);
    }
  });
});

const manifest = sealedManifest;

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

test('nested freeze passes the parent (Cloud) handle with the controller flags', () => {
  expect(
    controllerFreezeArgs('dev', {
      operation_id: 'op-1',
      execution_id: 'e-1',
      fencing_generation: 7,
    }),
  ).toEqual([
    '--env',
    'dev',
    '--operation-id',
    'op-1',
    '--execution-id',
    'e-1',
    '--fencing-generation',
    '7',
    '--json',
  ]);
});
