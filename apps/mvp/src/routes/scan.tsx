import { createFileRoute, useRouter } from '@tanstack/react-router';
import { useServerFn } from '@tanstack/react-start';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Button, Field, Input, Notice } from '../components/ui';
import { formatTime } from '../domain/time';
import {
  getScannerContext,
  leaveScanner,
  redeemInvitation,
  scanTicket,
} from '../functions/access.functions';
import type { ScanResult, ScanStatus } from '../server/services/admission.server';

export const Route = createFileRoute('/scan')({
  head: () => ({ meta: [{ title: 'Einlass-Scanner · ForumKit Demo' }] }),
  loader: async () => {
    const ctx = await getScannerContext();
    return ctx.ok ? ctx.data : null;
  },
  component: ScannerPage,
});

const statusText: Record<
  ScanStatus,
  { title: string; tone: 'ok' | 'warn' | 'danger' | 'info'; detail: string }
> = {
  admitted: { title: 'Eingelassen', tone: 'ok', detail: 'Erster Einlass erfasst.' },
  reentry: { title: 'Wiedereinlass', tone: 'ok', detail: 'Freigegebener Wiedereinlass erfasst.' },
  already_admitted: {
    title: 'Bereits eingelassen',
    tone: 'warn',
    detail: 'Kein erneuter Einlass. Bei Bedarf zum Info-Point.',
  },
  invalid: {
    title: 'Ungültiger Code',
    tone: 'danger',
    detail: 'Code unbekannt oder falsch abgetippt.',
  },
  revoked: {
    title: 'Pass gesperrt',
    tone: 'danger',
    detail: 'Dieser Pass wurde gesperrt. Bitte zum Info-Point.',
  },
  wrong_event: {
    title: 'Andere Veranstaltung',
    tone: 'danger',
    detail: 'Dieser Pass gilt nicht für diese Veranstaltung.',
  },
  not_open: {
    title: 'Einlass nicht geöffnet',
    tone: 'info',
    detail: 'Das Organisationsteam hat den Einlass noch nicht geöffnet.',
  },
};

const toneClass = {
  ok: 'border-forest bg-forest-wash text-forest',
  warn: 'border-alert bg-alert-wash text-alert',
  danger: 'border-danger bg-danger-wash text-danger',
  info: 'border-info bg-info-wash text-info',
} as const;

export function ScanResultCard({ result, timeZone }: { result: ScanResult; timeZone?: string }) {
  const meta = statusText[result.status];
  return (
    <div
      role="status"
      aria-live="assertive"
      className={`rounded-md border-2 p-4 ${toneClass[meta.tone]}`}
      data-testid="scan-result"
    >
      <p className="text-2xl font-bold">{meta.title}</p>
      <p className="mt-1 text-sm text-ink">{meta.detail}</p>
      {result.participant ? (
        <p className="mt-2 text-ink">
          <span className="font-semibold">{result.participant.label}</span> ·{' '}
          {result.participant.schoolCode}
          {result.participant.firstRoom ? ` · erste Runde: ${result.participant.firstRoom}` : ''}
        </p>
      ) : null}
      {result.status === 'already_admitted' && result.admittedAt && timeZone ? (
        <p className="text-sm text-ink">
          Erster Einlass um {formatTime(result.admittedAt, timeZone)}
        </p>
      ) : null}
    </div>
  );
}

function ScannerPage() {
  const ctx = Route.useLoaderData();
  return ctx ? (
    <Scanner eventName={ctx.eventName} label={ctx.label} phase={ctx.phase} />
  ) : (
    <ScannerLogin />
  );
}

function ScannerLogin() {
  const redeem = useServerFn(redeemInvitation);
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const raw = String(new FormData(e.currentTarget).get('code') ?? '');
    // A pasted full link works too: only the part after # is the code.
    const code = raw.includes('#') ? (raw.split('#').pop() ?? '') : raw;
    try {
      const r = await redeem({ data: { code, expect: 'scanner' } });
      if (r.ok) await router.invalidate();
      else setError(r.message);
    } catch {
      setError('Keine Verbindung.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <main id="inhalt" className="mx-auto max-w-md px-4 py-10">
      <h1 className="text-2xl font-semibold">Einlass-Scanner</h1>
      <p className="mt-2 text-muted">
        Öffne den Scanner-Link vom Orga-Team. Alternativ den Code hier eingeben.
      </p>
      <form onSubmit={submit} className="mt-6 flex flex-col gap-4">
        <Field label="Scanner-Code" error={error}>
          {(p) => (
            <Input
              {...p}
              name="code"
              autoComplete="off"
              spellCheck={false}
              className="font-mono text-lg"
            />
          )}
        </Field>
        <Button type="submit" busy={busy}>
          Scanner aktivieren
        </Button>
      </form>
    </main>
  );
}

type CameraState = 'idle' | 'starting' | 'scanning' | 'unsupported' | 'denied' | 'error';

interface Detector {
  detect(source: CanvasImageSource): Promise<ReadonlyArray<{ rawValue: string }>>;
}

/** Native BarcodeDetector when available, else the ZXing WASM ponyfill served from this origin. */
async function createDetector(): Promise<Detector> {
  const native = (globalThis as { BarcodeDetector?: new (o: { formats: string[] }) => Detector })
    .BarcodeDetector;
  if (native) {
    try {
      return new native({ formats: ['qr_code'] });
    } catch {
      // fall through to ponyfill
    }
  }
  const [{ BarcodeDetector, prepareZXingModule }, wasm] = await Promise.all([
    import('barcode-detector/ponyfill'),
    import('zxing-wasm/reader/zxing_reader.wasm?url'),
  ]);
  prepareZXingModule({
    overrides: {
      locateFile: (path: string, prefix: string) =>
        path.endsWith('.wasm') ? wasm.default : prefix + path,
    },
  });
  return new BarcodeDetector({ formats: ['qr_code'] });
}

function Scanner({ eventName, label, phase }: { eventName: string; label: string; phase: string }) {
  const scan = useServerFn(scanTicket);
  const leave = useServerFn(leaveScanner);
  const router = useRouter();
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const lastRef = useRef<{ code: string; at: number } | null>(null);
  const [camera, setCamera] = useState<CameraState>('idle');
  const [result, setResult] = useState<ScanResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState('');

  const submitCode = useCallback(
    async (code: string, method: 'qr' | 'manual') => {
      setBusy(true);
      setError(null);
      try {
        const r = await scan({ data: { code, method } });
        if (r.ok) {
          setResult(r.data);
          if (method === 'manual') setManual('');
        } else if (r.code === 'unauthenticated') {
          await router.invalidate();
        } else setError(r.message);
      } catch {
        setError('Keine Verbindung zum Server. Bitte manuell erneut versuchen.');
      } finally {
        setBusy(false);
      }
    },
    [scan, router],
  );

  const stopCamera = useCallback(() => {
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
    setCamera((c) => (c === 'scanning' || c === 'starting' ? 'idle' : c));
  }, []);

  useEffect(() => stopCamera, [stopCamera]);

  async function startCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
      setCamera('unsupported');
      return;
    }
    setCamera('starting');
    let detector: Detector;
    try {
      detector = await createDetector();
    } catch {
      setCamera('unsupported');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;
      await video.play();
      setCamera('scanning');
      const tick = async () => {
        if (!streamRef.current) return;
        try {
          const codes = await detector.detect(video);
          const value = codes[0]?.rawValue;
          const now = Date.now();
          // Ignore the same code for 3 s so one held-up pass is not sent repeatedly.
          if (value && !(lastRef.current?.code === value && now - lastRef.current.at < 3000)) {
            lastRef.current = { code: value, at: now };
            await submitCode(value, 'qr');
          }
        } catch {
          // transient decode errors are ignored
        }
        if (streamRef.current) setTimeout(() => void tick(), 250);
      };
      void tick();
    } catch (e) {
      setCamera(e instanceof DOMException && e.name === 'NotAllowedError' ? 'denied' : 'error');
    }
  }

  return (
    <main id="inhalt" className="mx-auto max-w-md px-4 py-6">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold">Einlass</h1>
          <p className="text-sm text-muted">
            {eventName} · {label}
          </p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={async () => {
            stopCamera();
            await leave();
            await router.invalidate();
          }}
        >
          Abmelden
        </Button>
      </div>
      {phase !== 'admission' ? (
        <div className="mt-4">
          <Notice tone="info">
            Der Einlass ist noch nicht geöffnet. Scans werden abgelehnt, bis das Organisationsteam
            ihn öffnet.
          </Notice>
        </div>
      ) : null}

      <section aria-labelledby="camera-heading" className="mt-5">
        <h2 id="camera-heading" className="sr-only">
          Kamera
        </h2>
        <div className="relative aspect-square w-full overflow-hidden rounded-md border border-rule bg-ink/90">
          <video
            ref={videoRef}
            className="h-full w-full object-cover"
            muted
            playsInline
            aria-label="Kamerabild"
          />
          {camera !== 'scanning' ? (
            <div className="absolute inset-0 flex items-center justify-center p-4 text-center text-sm text-white">
              {camera === 'starting'
                ? 'Kamera wird gestartet …'
                : camera === 'denied'
                  ? 'Kamerazugriff verweigert. Erlaube den Zugriff in den Browser-Einstellungen oder nutze die manuelle Eingabe.'
                  : camera === 'unsupported'
                    ? 'Dieser Browser unterstützt keinen Kamera-Scan. Bitte manuelle Eingabe nutzen.'
                    : camera === 'error'
                      ? 'Kamera konnte nicht gestartet werden. Bitte manuelle Eingabe nutzen.'
                      : 'Kamera ist aus.'}
            </div>
          ) : null}
        </div>
        <div className="mt-3 flex gap-2">
          {camera === 'scanning' ? (
            <Button variant="secondary" onClick={stopCamera}>
              Kamera stoppen
            </Button>
          ) : (
            <Button onClick={() => void startCamera()} disabled={camera === 'starting'}>
              Kamera starten
            </Button>
          )}
        </div>
      </section>

      <div className="mt-5" aria-live="polite">
        {result ? <ScanResultCard result={result} /> : null}
        {error ? <Notice tone="danger">{error}</Notice> : null}
      </div>

      <form
        className="mt-6 flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (manual.trim()) void submitCode(manual, 'manual');
        }}
      >
        <Field
          label="Code manuell eingeben"
          hint="Der 25-stellige Code steht unter dem QR-Code des Passes."
        >
          {(p) => (
            <Input
              {...p}
              value={manual}
              onChange={(e) => setManual(e.target.value)}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              className="font-mono"
              name="ticket"
            />
          )}
        </Field>
        <Button type="submit" variant="secondary" busy={busy} disabled={manual.trim().length === 0}>
          Prüfen
        </Button>
      </form>
      <p className="mt-6 text-xs text-muted">
        Der Scanner zeigt nur den Einlassstatus. Ohne Netz ist kein Einlass möglich: Ersatzweg ist
        der Infopunkt (Organisation → Einlass → Person nachschlagen).
      </p>
    </main>
  );
}
