/**
 * Global request middleware: the framework CSRF check for server functions,
 * plus same-origin enforcement for every other non-GET request (Better Auth
 * routes) and baseline security headers.
 */
import { createCsrfMiddleware, createMiddleware, createStart } from '@tanstack/react-start';
import { setResponseHeader } from '@tanstack/react-start/server';
import { getConfig } from './server/config.server';

const securityHeaders = createMiddleware().server(async ({ next, request }) => {
  const config = getConfig();
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const origin = request.headers.get('origin');
    const fetchSite = request.headers.get('sec-fetch-site');
    const sameOrigin = origin ? origin === config.baseUrl.origin : fetchSite === 'same-origin';
    if (!sameOrigin) {
      return new Response('Forbidden', { status: 403 });
    }
  }
  const dev = import.meta.env.DEV;
  setResponseHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${dev ? " 'unsafe-eval'" : ''}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      `connect-src 'self'${dev ? ' ws://127.0.0.1:* ws://localhost:*' : ''}`,
      "media-src 'self' blob:",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join('; '),
  );
  setResponseHeader('X-Content-Type-Options', 'nosniff');
  setResponseHeader('Referrer-Policy', 'no-referrer');
  setResponseHeader('X-Frame-Options', 'DENY');
  setResponseHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  setResponseHeader('Cache-Control', 'no-store');
  return next();
});

/** Framework CSRF protection for server functions (Origin / Sec-Fetch-Site). */
const csrf = createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === 'serverFn' });

export const startInstance = createStart(() => ({
  requestMiddleware: [csrf, securityHeaders],
}));
