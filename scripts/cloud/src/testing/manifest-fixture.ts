import { ARCHIVE_PREFIX, MANIFEST_VERSION } from '../contract';
import { canonicalJson, sha256 } from '../json-store';

/** A sealed FK-003C v1 freeze manifest (synthetic; no telemetry content). */
export function sealedManifest(
  overrides: Record<string, unknown> = {},
  environment: 'dev' | 'prod' = 'dev',
): string {
  const asset = (name: string) => ({
    key: `${ARCHIVE_PREFIX}/${environment}/assets/op-1/${name}.tar.gz-abc`,
    version_id: `v-${name}`,
    size: 10,
    sha256: 'abc',
  });
  const body: Record<string, unknown> = {
    manifest_version: MANIFEST_VERSION,
    environment,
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
