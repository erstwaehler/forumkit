/**
 * Crash / resume drill against the REAL local stack (containers), synthetic data only.
 *
 *   just --justfile justfiles/o11y.just crash-drill
 *
 * Unlike unit tests that simulate failures with fakes, this kills (SIGKILL, whole process group) a real lifecycle
 * process part-way through an operation and then proves what the operator can do next:
 *
 *   A. kill a `freeze` while it archives, refuse every competing mutation, `--resume` the same operation, restore the
 *      resulting manifest into an isolated stack and replay the recorded probes, then start from the frozen data and
 *      check the telemetry is still there.
 *   B. kill a `backup` while the stack is quiesced (intake closed), run `recover`, and prove intake reopens, the lock
 *      is released, no manifest was published and a normal backup works afterwards.
 *
 * Private data root and its own compose project. Never contacts AWS and never uses real data.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DEV_PORTS, OBSERVABILITY_DIR, REPO_ROOT } from './config';
import { fail } from './errors';
import { initDataDir, up } from './ops';
import { restore } from './restore';
import { randomHex, SYNTHETIC_SERVICE, sendSyntheticLogs, sendSyntheticTrace } from './synthetic';
import { readJson, removeTree, systemClock, writeJsonAtomic } from './util';
import { wireDev } from './wiring';

const root = join(OBSERVABILITY_DIR, '.data', 'crash-drill');
process.env['O11Y_DATA_DIR'] = root;
const CLI = join(REPO_ROOT, 'scripts/o11y/src/cli.ts');

const evidence: Record<string, unknown> = { started_at: new Date().toISOString() };
const steps: { name: string; seconds: number }[] = [];
evidence['steps'] = steps;
const checks: { name: string; ok: boolean; detail: string }[] = [];
evidence['checks'] = checks;

async function timed<T>(name: string, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  process.stderr.write(`[crash-drill] ${name} ...\n`);
  try {
    return await work();
  } finally {
    steps.push({ name, seconds: Math.round((Date.now() - started) / 100) / 10 });
  }
}

function check(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
  process.stderr.write(`[crash-drill] ${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}\n`);
  if (!ok) {
    throw fail('integrity', 'crash_drill_check', `${name}: ${detail}`);
  }
}

async function until(label: string, probe: () => Promise<boolean>, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe().catch(() => false)) {
      return;
    }
    await systemClock.sleep(1000);
  }
  throw fail('timeout', 'drill_wait', `timed out waiting for ${label}`);
}

type CliResult = {
  code: number;
  json: { ok: boolean; result?: Record<string, unknown>; error?: { code: string; kind: string } };
};

async function cli(args: string[]): Promise<CliResult> {
  const child = Bun.spawn(['bun', CLI, 'dev', ...args], {
    env: { ...process.env, O11Y_DATA_DIR: root },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, , code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const start = out.indexOf('{');
  return { code, json: JSON.parse(out.slice(start)) };
}

type Journal = {
  phases: Record<string, { state: string }>;
  controller: { fencing_generation: number };
};

/** Start a lifecycle command in its own process group and SIGKILL the group once `phase` is in progress. */
async function killDuring(args: string[], operationId: string, phase: string): Promise<number> {
  const child = Bun.spawn(['setsid', 'bun', CLI, 'dev', ...args], {
    env: { ...process.env, O11Y_DATA_DIR: root },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const journalPath = join(root, 'state', 'operations', `${operationId}.json`);
  const deadline = Date.now() + 240_000;
  let killedAt = '';
  while (Date.now() < deadline) {
    const journal = await readJson<Journal>(journalPath);
    if (journal?.phases[phase]?.state === 'in_progress') {
      killedAt = phase;
      break;
    }
    if (journal?.phases[phase]?.state === 'done') {
      break; // too late: the phase finished between polls
    }
    await Bun.sleep(100);
  }
  // `setsid` made the child its own session leader: kill the whole group (bun, compose helpers, aws, tar).
  Bun.spawnSync(['pkill', '-KILL', '-s', String(child.pid)]);
  child.kill('SIGKILL');
  await child.exited;
  if (killedAt === '') {
    throw fail(
      'precondition',
      'kill_window_missed',
      `phase ${phase} finished before it could be killed`,
    );
  }
  return child.pid;
}

const traceVisible = (port: number, id: string) => async (): Promise<boolean> =>
  (await fetch(`http://127.0.0.1:${port}/api/traces/${id}`)).ok;

async function manifests(archiveRoot: string): Promise<string[]> {
  const entries = await readdir(join(archiveRoot, 'objects')).catch(() => []);
  return entries.filter((name) => decodeURIComponent(name).includes('/manifests/'));
}

async function main(): Promise<void> {
  const { ctx, harness } = await wireDev({ dataRoot: root });
  await ctx.runtime.removeRuntime().catch(() => undefined);
  await removeTree(root);
  await initDataDir(ctx);
  const ports = DEV_PORTS;
  const token = (await Bun.file(join(root, 'secrets/ingest-token')).text()).trim();
  const ingest = { httpUrl: `http://127.0.0.1:${ports.otlpHttp}`, token };

  await timed('up', () => up(ctx));
  const seed = Array.from({ length: 3 }, () => randomHex(16));
  await timed('seed', async () => {
    for (const id of seed) {
      await sendSyntheticTrace(ingest, id, new Date());
    }
    await sendSyntheticLogs(ingest, new Date(), 20, 3 * 3600);
    for (const id of seed) {
      await until(`trace ${id.slice(0, 8)}`, traceVisible(ports.tempo, id));
    }
    await systemClock.sleep(45_000);
  });
  await Bun.write(
    join(root, 'synthetic.json'),
    JSON.stringify({
      trace_ids: seed,
      promql: ['count_over_time(up{job="prometheus"}[10m])'],
      loki_selector: `{service_name="${SYNTHETIC_SERVICE}"}`,
    }),
  );

  // ---------------------------------------------------------------- A: kill a freeze, resume it
  const freezeId = 'crash-freeze-a';
  await timed('A:kill-freeze-during-archive', () =>
    killDuring(['freeze', '--operation-id', freezeId], freezeId, 'archive'),
  );
  const journalA = await readJson<Journal>(join(root, 'state/operations', `${freezeId}.json`));
  const generationBefore = journalA?.controller.fencing_generation ?? 0;
  check(
    'A:journal-shows-interrupted-archive',
    journalA?.phases['archive']?.state === 'in_progress' &&
      journalA.phases['intake_closed']?.state === 'done',
    `phases: ${Object.entries(journalA?.phases ?? {})
      .map(([n, p]) => `${n}=${p.state}`)
      .join(' ')}`,
  );
  const lockAfterKill = await readJson<{ operation_id: string }>(join(root, 'state/lock.json'));
  check(
    'A:lock-left-held-by-dead-writer',
    lockAfterKill?.operation_id === freezeId,
    'lock.json present',
  );
  check(
    'A:no-manifest-published',
    (await manifests(ctx.layout.archive)).length === 0,
    'archive has no manifest',
  );
  const statusDuring = await cli(['status']);
  check(
    'A:status-reports-in-progress',
    statusDuring.json.result?.['in_progress_operation'] === freezeId,
    String(statusDuring.json.result?.['in_progress_operation']),
  );
  const competing = await cli(['backup', '--operation-id', 'competing']);
  check(
    'A:competing-mutation-refused',
    competing.code === 4 || competing.code === 3,
    `exit ${competing.code} ${competing.json.error?.code}`,
  );
  const upRefused = await cli(['up']);
  check(
    'A:up-refused-while-incomplete',
    upRefused.code !== 0,
    `exit ${upRefused.code} ${upRefused.json.error?.code}`,
  );

  const resumed = await timed('A:resume-freeze', () =>
    cli(['freeze', '--operation-id', freezeId, '--resume']),
  );
  check('A:resume-succeeds', resumed.code === 0 && resumed.json.ok, `exit ${resumed.code}`);
  const manifestId = String(resumed.json.result?.['backup_id']);
  const journalResumed = await readJson<Journal>(
    join(root, 'state/operations', `${freezeId}.json`),
  );
  check(
    'A:fencing-generation-advanced',
    (journalResumed?.controller.fencing_generation ?? 0) > generationBefore,
    `${generationBefore} -> ${journalResumed?.controller.fencing_generation}`,
  );
  check(
    'A:runtime-removed-after-verified-manifest',
    (await ctx.runtime.status()).every((s) => s.state !== 'running'),
    'no service running',
  );
  check(
    'A:single-manifest',
    (await manifests(ctx.layout.archive)).length === 1,
    'exactly one manifest',
  );

  const report = await timed('A:restore-resumed-manifest', () =>
    restore(ctx, harness, {
      manifestId,
      expectedManifestSha256: String(resumed.json.result?.['manifest_sha256']),
    }),
  );
  check(
    'A:restore-replays-baseline',
    report.passed && report.checks.some((c) => c.name.startsWith('probe:')),
    `${report.checks.length} checks, ${report.checks.filter((c) => c.name.startsWith('probe:')).length} probes`,
  );

  await timed('A:up-from-frozen-data', () => up(ctx));
  await until('seed traces after resumed freeze', async () => {
    for (const id of seed) {
      if (!(await traceVisible(ports.tempo, id)())) {
        return false;
      }
    }
    return true;
  });
  check('A:telemetry-survived-kill-and-resume', true, `${seed.length} traces served after up`);

  // ---------------------------------------------------------------- B: kill a backup, recover
  const backupId = 'crash-backup-b';
  await timed('B:kill-backup-while-quiesced', () =>
    killDuring(['backup', '--operation-id', backupId], backupId, 'tempo_drain'),
  );
  const collectorDown = (await ctx.runtime.status()).find((s) => s.name === 'otel-collector');
  check(
    'B:intake-closed-after-crash',
    collectorDown?.state !== 'running',
    `collector ${collectorDown?.state}`,
  );
  const refused = await fetch(`${ingest.httpUrl}/v1/traces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: '{}',
  }).then(
    () => false,
    () => true,
  );
  check('B:ingestion-endpoint-down', refused, 'connection refused while intake is closed');

  const recovered = await timed('B:recover', () => cli(['recover', '--operation-id', backupId]));
  check('B:recover-succeeds', recovered.code === 0 && recovered.json.ok, `exit ${recovered.code}`);
  const after = await ctx.runtime.status();
  check(
    'B:all-services-running',
    after.every((s) => s.state === 'running'),
    'every service running',
  );
  const probeTrace = randomHex(16);
  await sendSyntheticTrace(ingest, probeTrace, new Date());
  await until('post-recovery trace', traceVisible(ports.tempo, probeTrace));
  check('B:intake-reopened', true, 'a new synthetic trace was accepted and queried');
  check(
    'B:no-manifest-from-crashed-backup',
    (await manifests(ctx.layout.archive)).length === 1,
    'still exactly the one manifest from A',
  );
  const journalB = await readJson<{ outcome: string }>(
    join(root, 'state/operations', `${backupId}.json`),
  );
  check('B:journal-settled', journalB?.outcome === 'aborted', `outcome ${journalB?.outcome}`);
  const lockGone = !(await Bun.file(join(root, 'state/lock.json')).exists());
  check('B:lock-released', lockGone, 'lock.json removed');
  const normal = await timed('B:backup-after-recovery', () => cli(['backup']));
  check('B:normal-backup-succeeds', normal.code === 0 && normal.json.ok, `exit ${normal.code}`);

  await ctx.runtime.removeRuntime();
  evidence['finished_at'] = new Date().toISOString();
  evidence['passed'] = checks.every((c) => c.ok);
  await writeJsonAtomic(
    join(REPO_ROOT, 'infrastructure/monitoring/evidence/crash-resume-evidence.json'),
    evidence,
  );
  process.stdout.write(`${JSON.stringify({ ok: true, checks: checks.length, steps }, null, 2)}\n`);
}

try {
  await main();
} catch (error) {
  evidence['failure'] = error instanceof Error ? error.message : String(error);
  evidence['passed'] = false;
  evidence['finished_at'] = new Date().toISOString();
  await writeJsonAtomic(
    join(REPO_ROOT, 'infrastructure/monitoring/evidence/crash-resume-evidence.failed.json'),
    evidence,
  ).catch(() => undefined);
  process.stderr.write(`[crash-drill] FAILED: ${evidence['failure']}\n`);
  process.exit(1);
}
