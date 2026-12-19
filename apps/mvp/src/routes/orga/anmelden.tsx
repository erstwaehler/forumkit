import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { Button, Field, Input, Notice } from '../../components/ui';

export const Route = createFileRoute('/orga/anmelden')({
  head: () => ({ meta: [{ title: 'Anmelden · ForumKit Orga' }] }),
  component: Login,
});

function Login() {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: String(form.get('email') ?? ''),
          password: String(form.get('password') ?? ''),
        }),
      });
      if (response.ok) {
        await navigate({ to: '/orga' });
        return;
      }
      setError(
        response.status === 429
          ? 'Zu viele Anmeldeversuche. Bitte warte eine Minute.'
          : 'E-Mail-Adresse oder Passwort ist nicht korrekt.',
      );
    } catch {
      setError('Keine Verbindung zum Server.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main id="inhalt" className="mx-auto max-w-sm px-4 py-12">
      <h1 className="text-2xl font-semibold">Anmeldung Organisation</h1>
      <p className="mt-2 text-sm text-muted">
        Konten werden nur lokal eingerichtet (<code>bun run db:seed</code>). Eine öffentliche
        Registrierung gibt es nicht.
      </p>
      <form className="mt-6 flex flex-col gap-4" onSubmit={submit} noValidate>
        <Field label="E-Mail-Adresse">
          {(p) => <Input {...p} name="email" type="email" autoComplete="username" required />}
        </Field>
        <Field label="Passwort">
          {(p) => (
            <Input
              {...p}
              name="password"
              type="password"
              autoComplete="current-password"
              required
            />
          )}
        </Field>
        {error ? <Notice tone="danger">{error}</Notice> : null}
        <Button type="submit" busy={busy}>
          Anmelden
        </Button>
      </form>
    </main>
  );
}
