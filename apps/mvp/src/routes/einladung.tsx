import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { useEffect, useRef, useState } from 'react';
import { Notice } from '../components/ui';
import { redeemInvitation } from '../functions/access.functions';

/**
 * Invitation link target: /einladung#<token>.
 *
 * The token lives in the URL fragment, which browsers never send to the
 * server (no access logs, no Referer). The page removes it from the address
 * bar and history before anything else, then exchanges it for an HttpOnly
 * session cookie and continues to the role's view.
 */
export const Route = createFileRoute('/einladung')({
  head: () => ({
    meta: [{ title: 'Einladung · ForumKit' }, { name: 'referrer', content: 'no-referrer' }],
  }),
  component: Invitation,
});

const targets = {
  participant: '/teilnahme/themen',
  scanner: '/scan',
  infopoint: '/info',
} as const;

function Invitation() {
  const redeem = useServerFn(redeemInvitation);
  const navigate = useNavigate();
  const [state, setState] = useState<'working' | 'missing' | 'failed'>('working');
  const [message, setMessage] = useState('');
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = window.location.hash.slice(1);
    // Strip the token before any network request or navigation.
    window.history.replaceState(null, '', window.location.pathname);
    if (!token) {
      setState('missing');
      return;
    }
    void redeem({ data: { code: token } })
      .then(async (result) => {
        if (result.ok) {
          await navigate({ to: targets[result.data.kind], replace: true });
          return;
        }
        setMessage(result.message);
        setState('failed');
      })
      .catch(() => {
        setMessage('Keine Verbindung zum Server. Bitte versuche es erneut.');
        setState('failed');
      });
  }, [redeem, navigate]);

  return (
    <main id="inhalt" className="mx-auto max-w-md px-4 py-12">
      <h1 className="text-2xl font-semibold">Einladung</h1>
      <div className="mt-4" aria-live="polite">
        {state === 'working' ? <p className="text-muted">Einladung wird geprüft …</p> : null}
        {state === 'missing' ? (
          <Notice tone="warn" title="Kein Einladungslink">
            Öffne den vollständigen Link aus deiner Einladung oder gib deinen Code ein.
          </Notice>
        ) : null}
        {state === 'failed' ? (
          <Notice tone="danger" title="Das hat nicht geklappt">
            {message}
          </Notice>
        ) : null}
      </div>
      {state !== 'working' ? (
        <p className="mt-6 text-sm">
          <Link to="/teilnahme" className="font-semibold text-forest underline">
            Code von Hand eingeben
          </Link>
        </p>
      ) : null}
    </main>
  );
}
