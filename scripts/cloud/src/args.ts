import { fail } from './types';

/** Flags that would bypass review. They are rejected everywhere, for every environment. */
const FORBIDDEN = new Set([
  '--auto-approve',
  '-auto-approve',
  '--yes',
  '-y',
  '--force',
  '--approve-all',
]);

export interface ParsedArgs {
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, readonly string[]>;
}

const BOOLEAN_FLAGS = new Set(['--json', '--confirm-prior-terminated', '--first-run']);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    const name = arg.split('=')[0] ?? arg;
    if (FORBIDDEN.has(name)) {
      throw fail(
        'usage',
        `${name} is not supported. Each plan digest must be approved explicitly.`,
      );
    }
    if (!arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    if (BOOLEAN_FLAGS.has(arg)) {
      flags.set(arg, ['true']);
      continue;
    }
    const [key, inline] = arg.includes('=')
      ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
      : [arg, undefined];
    const value = inline ?? argv[i + 1];
    if (value === undefined || (inline === undefined && value.startsWith('-'))) {
      throw fail('usage', `${key} needs a value.`);
    }
    if (inline === undefined) i += 1;
    flags.set(key, [...(flags.get(key) ?? []), value]);
  }
  return { positional, flags };
}

export function flag(args: ParsedArgs, name: string): string | undefined {
  return args.flags.get(name)?.at(-1);
}

export function flags(args: ParsedArgs, name: string): readonly string[] {
  return args.flags.get(name) ?? [];
}

export function has(args: ParsedArgs, name: string): boolean {
  return args.flags.has(name);
}

export const DIGEST = /^[a-f0-9]{64}$/;
