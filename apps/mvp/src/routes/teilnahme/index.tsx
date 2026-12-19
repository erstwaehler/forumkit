import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { type FormEvent, useEffect, useState } from 'react';
import { Button, Field, Input, Notice } from '../../components/ui';
import { getParticipantHome, redeemParticipant } from '../../functions/access.functions';

export const Route = createFileRoute('/teilnahme/')({
  head: () => ({ meta: [{ title: 'Teilnahme · ForumKit Demo' }] }),
  beforeLoad: async () => {
    const home = await getParticipantHome();
    if (home.ok) throw redirect({ to: '/teilnahme/themen' });
  },
  component: Entry,
});

function Entry() {
  const redeem = useServerFn(redeemParticipant);
  const navigate = useNavigate();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Optional prefill from the URL fragment (#CODE). Fragments are never sent to the server.
  useEffect(() => {
    const hash = window.location.hash.slice(1);
    if (/^[0-9A-Za-z-]{20,30}$/.test(hash)) {
      setCode(hash.toUpperCase());
      history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await redeem({ data: { code } });
      if (result.ok) await navigate({ to: '/teilnahme/themen' });
      else setError(result.message);
    } catch {
      setError('Keine Verbindung. Bitte versuche es erneut.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main id="inhalt" className="mx-auto max-w-md px-4 py-10">
      <h1 className="text-2xl font-semibold">Willkommen zum Erstwählerforum</h1>
      <p className="mt-2 text-muted">
        Gib den Einladungscode ein, den du über deine Schule bekommen hast. Danach kannst du deine
        Wunschthemen wählen.
      </p>
      <form onSubmit={submit} className="mt-6 flex flex-col gap-4" noValidate>
        <Field
          label="Einladungscode"
          hint="20 Zeichen, Bindestriche und Groß-/Kleinschreibung sind egal"
          error={error}
        >
          {(p) => (
            <Input
              {...p}
              name="code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              className="font-mono text-lg tracking-wider"
              placeholder="XXXX-XXXX-XXXX-XXXX-XXXX"
              required
            />
          )}
        </Field>
        <Button type="submit" busy={busy} disabled={code.trim().length === 0}>
          Weiter
        </Button>
        {error ? <Notice tone="danger">{error}</Notice> : null}
      </form>
      <p className="mt-8 text-xs text-muted">
        Wir speichern nur deinen Anzeigenamen, deine Schule und deine Themenwünsche. Deine Wünsche
        sieht nur das Organisationsteam, und nur zur Zuteilung.
      </p>
    </main>
  );
}
