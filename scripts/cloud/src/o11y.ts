import { Effect } from 'effect';
import type { O11yController, O11yManifest, O11yObservation } from './ports';
import { type CloudError, type Environment, fail } from './types';

/**
 * Observability preflight for a `dead` transition (FK-003 step 1 and 4).
 * Runs before application intake closes, so a rejection leaves the
 * application untouched.
 */
export type O11yDecision =
  | { readonly kind: 'freeze' }
  | { readonly kind: 'adopt'; readonly manifest: O11yManifest }
  | { readonly kind: 'resume-freeze'; readonly childOperationId: string }
  | { readonly kind: 'skip-no-data' }
  | { readonly kind: 'reject'; readonly reason: string };

function matchesHost(manifest: O11yManifest, observation: O11yObservation): boolean {
  const volumes = [...manifest.volumeIds].sort();
  const attached = [...observation.volumeIds].sort();
  return (
    manifest.instanceId === observation.instanceId &&
    volumes.length === attached.length &&
    volumes.every((v, i) => v === attached[i])
  );
}

export function decideForDead(
  environment: Environment,
  observation: O11yObservation,
): O11yDecision {
  if (observation.inProgressFreeze) {
    return { kind: 'resume-freeze', childOperationId: observation.inProgressFreeze.operationId };
  }
  if (observation.host === 'running') return { kind: 'freeze' };

  const noData =
    observation.dataVolumeState === 'empty' &&
    observation.telemetryObjects === 0 &&
    observation.manifests.length === 0;

  if (observation.host === 'absent') {
    if (noData) return { kind: 'skip-no-data' };
    if (observation.dataVolumeState !== 'empty' || observation.telemetryObjects > 0) {
      const latest = observation.manifests.find((m) => m.complete && m.verified);
      if (latest) return { kind: 'adopt', manifest: latest };
      return {
        kind: 'reject',
        reason:
          'Observability data exists without a host or a verified backup manifest. Recover observability first.',
      };
    }
  }

  // Stopped host.
  if (noData && environment === 'dev') return { kind: 'skip-no-data' };
  const candidate = [...observation.manifests]
    .reverse()
    .find((m) => m.complete && m.verified && matchesHost(m, observation));
  if (candidate && !observation.startedSinceLatestManifest) {
    return { kind: 'adopt', manifest: candidate };
  }
  return {
    kind: 'reject',
    reason:
      'The observability host is stopped and holds data, but no completed freeze manifest matches it. ' +
      'Start observability under the current mode and retry so it can be frozen.',
  };
}

/** Used when FK-003C's runtime is not installed: inspect works, freeze fails closed. */
export function unavailableO11y(inspect: O11yController['inspect']): O11yController {
  const unavailable = (): Effect.Effect<never, CloudError> =>
    Effect.fail(
      fail(
        'o11y-unavailable',
        'The FK-003C observability freeze runtime (scripts/o11y) is not available. A running or data-bearing host cannot be frozen.',
      ),
    );
  return { inspect, freeze: unavailable, verifyManifest: unavailable };
}
