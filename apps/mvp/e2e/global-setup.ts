export default async function globalSetup() {
  const child = Bun.spawn(['bun', 'scripts/e2e-setup.ts'], {
    cwd: `${import.meta.dir}/..`,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if ((await child.exited) !== 0) throw new Error('e2e database setup failed');
}
