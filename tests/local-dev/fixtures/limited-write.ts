// Run under `ulimit -f` by objects.test.ts so a large write fails after the file is created.
import { Effect } from 'effect';
import { localObjects } from '../../../scripts/local-dev/adapters';

const [directory, key] = Bun.argv.slice(2);
if (!directory || !key) throw new Error('Usage: limited-write.ts <directory> <key>');
const objects = localObjects(directory);
const outcome = (effect: Effect.Effect<void, Error>) =>
  Effect.runPromise(Effect.match(effect, { onSuccess: () => true, onFailure: () => false }));
const large = await outcome(objects.put(key, new Uint8Array(8192)));
const small = await outcome(objects.put(key, new Uint8Array(64).fill(7)));
console.info(JSON.stringify({ largeSucceeded: large, retrySucceeded: small }));
