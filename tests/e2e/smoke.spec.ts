import { expect, test } from '@playwright/test';
import { Effect } from 'effect';

const browserAction = (label: string, action: () => Promise<unknown>) =>
  Effect.tryPromise({
    try: action,
    catch: (cause) =>
      new Error(`${label}: ${cause instanceof Error ? cause.message : String(cause)}`),
  });

test('shows a useful local message when Core is unavailable', ({ page }) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* browserAction('open home page', () => page.goto('/'));
      yield* browserAction('show main heading', () =>
        expect(
          page.getByRole('heading', { name: 'Ein Gespräch beginnt mit einer Verbindung.' }),
        ).toBeVisible(),
      );
      yield* browserAction('show Core heading', () =>
        expect(page.getByRole('heading', { name: 'Core Service' })).toBeVisible(),
      );
      yield* browserAction('show unavailable status', () =>
        expect(page.getByText('Nicht erreichbar', { exact: true })).toBeVisible(),
      );
      yield* browserAction('show recovery message', () =>
        expect(page.getByText(/Starte die lokale Umgebung mit just dev/)).toBeVisible(),
      );
      yield* browserAction('retry the Core check', () =>
        page.getByRole('button', { name: 'Erneut prüfen' }).click(),
      );
      yield* browserAction('keep unavailable status after retry', () =>
        expect(page.getByText('Nicht erreichbar', { exact: true })).toBeVisible(),
      );
    }),
  ));

test('fits a narrow viewport without hiding the status action', ({ page }) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* browserAction('set mobile viewport', () =>
        page.setViewportSize({ width: 360, height: 740 }),
      );
      yield* browserAction('open home page at mobile size', () => page.goto('/'));
      yield* browserAction('show retry action at mobile size', () =>
        expect(page.getByRole('button', { name: 'Erneut prüfen' })).toBeVisible(),
      );
      yield* browserAction('show Core heading at mobile size', () =>
        expect(page.getByRole('heading', { name: 'Core Service' })).toBeVisible(),
      );
    }),
  ));
