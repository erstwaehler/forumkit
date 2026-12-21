/**
 * Application runtime: one ManagedRuntime per process composing the SQL layer
 * and the domain services. Server functions call `runAction`, which converts
 * typed domain errors into a serializable result and hides everything else.
 */
import { Cause, type Effect, Exit, Layer, ManagedRuntime, Option } from 'effect';
import type * as SqlClient from 'effect/sql/SqlClient';
import { type ActionResult, DomainError } from '../domain/errors';
import { getConfig, type MvpConfig } from './config.server';
import { makeSqlLayer } from './db.server';
import { AccessService } from './services/access.server';
import { AdmissionService } from './services/admission.server';
import { AllocationService } from './services/allocation.server';
import { MembershipService } from './services/membership.server';
import { PreferenceService } from './services/preferences.server';
import { RosterService } from './services/roster.server';
import { EventService } from './services/structure.server';

export type AppServices =
  | SqlClient.SqlClient
  | AccessService
  | AdmissionService
  | AllocationService
  | MembershipService
  | PreferenceService
  | RosterService
  | EventService;

export const makeAppLayer = (config: Pick<MvpConfig, 'databaseUrl'>, maxConnections = 10) =>
  Layer.mergeAll(
    AccessService.layer,
    AdmissionService.layer,
    AllocationService.layer,
    MembershipService.layer,
    PreferenceService.layer,
    RosterService.layer,
    EventService.layer,
  ).pipe(Layer.provideMerge(makeSqlLayer(config, maxConnections)));

let runtime: ManagedRuntime.ManagedRuntime<AppServices, unknown> | undefined;

export function getRuntime() {
  runtime ??= ManagedRuntime.make(makeAppLayer(getConfig()));
  return runtime;
}

export async function disposeRuntime() {
  if (runtime) await runtime.dispose();
  runtime = undefined;
}

/** Runs an effect and returns a safe envelope. Defects are logged without payloads. */
export async function runAction<A>(
  effect: Effect.Effect<A, DomainError, AppServices>,
): Promise<ActionResult<A>> {
  const exit = await getRuntime().runPromiseExit(effect);
  return toResult(exit);
}

export function toResult<A>(exit: Exit.Exit<A, unknown>): ActionResult<A> {
  if (Exit.isSuccess(exit)) return { ok: true, data: exit.value };
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isSome(failure) && failure.value instanceof DomainError) {
    const e = failure.value;
    return {
      ok: false,
      code: e.code,
      message: e.message,
      ...(e.issues ? { issues: e.issues } : {}),
    };
  }
  console.error(
    JSON.stringify({ event: 'mvp.action.defect', cause: Cause.pretty(exit.cause).split('\n')[0] }),
  );
  return {
    ok: false,
    code: 'unavailable',
    message: 'Ein interner Fehler ist aufgetreten. Bitte versuche es erneut.',
  };
}
