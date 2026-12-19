import { createFileRoute } from '@tanstack/react-router';
import { getAuth } from '../../../server/auth.server';

/** Better Auth endpoints (sign-in/out, session). Signup is disabled in the config. */
export const Route = createFileRoute('/api/auth/$')({
  server: {
    handlers: {
      GET: ({ request }) => getAuth().handler(request),
      POST: ({ request }) => getAuth().handler(request),
    },
  },
});
