import { $ } from 'bun';
import { Effect } from 'effect';

const root = `${import.meta.dir}/..`;
const generatedDirectory = `${root}/packages/proto/src/gen`;
const temporaryDirectory = `${root}/.tmp/proto-check-${crypto.randomUUID()}`;
const temporaryOutput = `${temporaryDirectory}/generated`;
const temporaryTemplate = `${temporaryDirectory}/buf.gen.yaml`;
const templatePath = `${root}/buf.gen.yaml`;
const expectedOutputLine = '    out: packages/proto/src/gen';

const program = Effect.scoped(
  Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.succeed(temporaryDirectory), (directory) =>
      Effect.tryPromise({
        try: () => $`rm -rf ${directory}`.quiet(),
        catch: () => new Error('Could not remove temporary Protobuf output'),
      }).pipe(Effect.ignore),
    );

    const template = yield* Effect.tryPromise({
      try: () => Bun.file(templatePath).text(),
      catch: () => new Error('Could not read buf.gen.yaml'),
    });
    if (!template.includes(expectedOutputLine)) {
      return yield* Effect.fail(
        new Error('buf.gen.yaml no longer uses the expected generated output directory'),
      );
    }
    yield* Effect.tryPromise({
      try: () =>
        Bun.write(
          temporaryTemplate,
          template.replace(expectedOutputLine, `    out: ${temporaryOutput}`),
          { createPath: true },
        ),
      catch: () => new Error('Could not write temporary Buf configuration'),
    });

    const generation = yield* Effect.sync(() =>
      Bun.spawnSync(['bun', 'run', 'buf', '--', 'generate', '--template', temporaryTemplate], {
        cwd: root,
        stdout: 'inherit',
        stderr: 'inherit',
      }),
    );
    if (generation.exitCode !== 0) {
      return yield* Effect.fail(
        new Error(`Buf generation failed with exit code ${generation.exitCode}`),
      );
    }

    const [expectedFiles, actualFiles] = yield* Effect.all(
      [listTypeScriptFiles(generatedDirectory), listTypeScriptFiles(temporaryOutput)],
      { concurrency: 'unbounded' },
    );
    if (JSON.stringify(expectedFiles) !== JSON.stringify(actualFiles)) {
      return yield* Effect.fail(
        new Error(
          `Generated TypeScript file list differs. Expected: ${expectedFiles.join(', ')}; actual: ${actualFiles.join(', ')}`,
        ),
      );
    }

    for (const file of expectedFiles) {
      const [expected, actual] = yield* Effect.all(
        [readBytes(`${generatedDirectory}/${file}`), readBytes(`${temporaryOutput}/${file}`)],
        { concurrency: 'unbounded' },
      );
      if (!bytesEqual(expected, actual)) {
        return yield* Effect.fail(new Error(`Generated Protobuf output is stale: ${file}`));
      }
    }

    yield* Effect.sync(() =>
      console.log(`Verified ${expectedFiles.length} generated Protobuf files.`),
    );
  }),
);

function listTypeScriptFiles(directory: string): Effect.Effect<string[], Error> {
  return Effect.tryPromise({
    try: async () => {
      const files: string[] = [];
      for await (const path of new Bun.Glob('**/*.ts').scan({ cwd: directory, onlyFiles: true })) {
        files.push(path);
      }
      return files.sort();
    },
    catch: () => new Error(`Could not list generated files in ${directory}`),
  });
}

function readBytes(path: string): Effect.Effect<Uint8Array, Error> {
  return Effect.tryPromise({
    try: async () => new Uint8Array(await Bun.file(path).arrayBuffer()),
    catch: () => new Error(`Could not read generated file ${path}`),
  });
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

try {
  await Effect.runPromise(program);
} catch {
  console.error('Protobuf generation check failed.');
  throw new Error('Protobuf generation check failed');
}
