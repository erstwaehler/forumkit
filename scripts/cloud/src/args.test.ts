import { describe, expect, test } from 'bun:test';
import { flag, flags, parseArgs } from './args';
import { CloudError } from './types';

describe('command-line arguments', () => {
  test('rejects every auto-approve style flag', () => {
    for (const forbidden of [
      '--auto-approve',
      '-auto-approve',
      '--yes',
      '-y',
      '--force',
      '--approve-all',
      '--auto-approve=true',
    ]) {
      expect(() => parseArgs(['apply', 'prod', 'live', forbidden])).toThrow(CloudError);
    }
  });

  test('collects repeated digest approvals and boolean flags', () => {
    const args = parseArgs([
      'apply',
      'dev',
      'slim',
      '--approve',
      'a'.repeat(64),
      `--approve=${'b'.repeat(64)}`,
      '--confirm-prior-terminated',
      '--reason',
      'runner cancelled',
    ]);
    expect(args.positional).toEqual(['apply', 'dev', 'slim']);
    expect(flags(args, '--approve')).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
    expect(flag(args, '--confirm-prior-terminated')).toBe('true');
    expect(flag(args, '--reason')).toBe('runner cancelled');
  });

  test('requires values for value flags', () => {
    expect(() => parseArgs(['apply', 'dev', 'slim', '--approve'])).toThrow(CloudError);
    expect(() => parseArgs(['apply', 'dev', 'slim', '--resume', '--approve', 'x'])).toThrow(
      CloudError,
    );
  });
});
