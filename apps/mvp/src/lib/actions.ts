import { notFound, redirect, useRouter } from '@tanstack/react-router';
import { useCallback, useState } from 'react';
import type { ActionResult } from '../domain/errors';

/**
 * Unwraps a loader result; unauthenticated callers are redirected to `loginTo`,
 * unknown or inaccessible resources render the not-found page.
 */
export function must<A>(result: ActionResult<A>, loginTo: string): A {
  if (result.ok) return result.data;
  if (result.code === 'unauthenticated') throw redirect({ to: loginTo });
  if (result.code === 'not_found' || result.code === 'forbidden') throw notFound();
  throw new Error(result.message);
}

export interface ActionState {
  readonly busy: boolean;
  readonly error: string | null;
  readonly issues: ReadonlyArray<{ readonly line?: number; readonly message: string }>;
}

/**
 * Runs a mutation, exposes busy/error state for accessible feedback and
 * revalidates route loaders after success so the UI shows persisted data.
 */
export function useAction() {
  const router = useRouter();
  const [state, setState] = useState<ActionState>({ busy: false, error: null, issues: [] });
  const run = useCallback(
    async <A>(
      call: () => Promise<ActionResult<A>>,
      options: { invalidate?: boolean } = {},
    ): Promise<A | null> => {
      setState({ busy: true, error: null, issues: [] });
      let result: ActionResult<A>;
      try {
        result = await call();
      } catch {
        result = {
          ok: false,
          code: 'unavailable',
          message: 'Keine Verbindung zum Server. Bitte versuche es erneut.',
        };
      }
      if (!result.ok) {
        setState({ busy: false, error: result.message, issues: result.issues ?? [] });
        return null;
      }
      setState({ busy: false, error: null, issues: [] });
      if (options.invalidate !== false) await router.invalidate();
      return result.data;
    },
    [router],
  );
  const reset = useCallback(() => setState({ busy: false, error: null, issues: [] }), []);
  return { ...state, run, reset };
}

export function downloadText(filename: string, content: string, type = 'text/csv;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
