import { describe, expect, it } from 'bun:test';
import { requireAppEnvironment, requireProductionSecret } from './runtime';

describe('runtime configuration', () => {
  it('accepts only named app environments', () => {
    expect(requireAppEnvironment('development')).toBe('development');
    expect(requireAppEnvironment('test')).toBe('test');
    expect(requireAppEnvironment('production')).toBe('production');
    expect(() => requireAppEnvironment(undefined)).toThrow(
      'APP_ENV must be development, test, or production',
    );
  });

  it('requires a secret in all environments and adequate length in production', () => {
    expect(() => requireProductionSecret('development', 'SECRET', undefined)).toThrow(
      'SECRET must be set',
    );
    expect(requireProductionSecret('development', 'SECRET', 'local-placeholder')).toBe(
      'local-placeholder',
    );
    expect(() => requireProductionSecret('production', 'SECRET', 'short')).toThrow(
      'SECRET must be set to at least 32 characters',
    );
    expect(requireProductionSecret('production', 'SECRET', 'a'.repeat(32))).toBe('a'.repeat(32));
  });
});
