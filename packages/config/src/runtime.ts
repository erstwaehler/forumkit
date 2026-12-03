export type AppEnvironment = 'development' | 'test' | 'production';

export function requireAppEnvironment(value: string | undefined): AppEnvironment {
  if (value === 'development' || value === 'test' || value === 'production') {
    return value;
  }
  throw new Error('APP_ENV must be development, test, or production');
}

export function requireProductionSecret(
  environment: AppEnvironment,
  name: string,
  value: string | undefined,
): string {
  if (!value || (environment === 'production' && value.length < 32)) {
    const requirement = environment === 'production' ? ' to at least 32 characters' : '';
    throw new Error(`${name} must be set${requirement}`);
  }
  return value;
}
