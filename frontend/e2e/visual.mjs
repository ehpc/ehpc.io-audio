import { spawnSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(frontend, '..');
const lock = JSON.parse(await readFile(resolve(frontend, 'package-lock.json'), 'utf8'));
const version = lock.packages['node_modules/@playwright/test'].version;
const dockerfile = 'frontend/e2e/Dockerfile.visual';
const definition = await readFile(resolve(root, dockerfile), 'utf8');
if (!definition.includes(`mcr.microsoft.com/playwright:v${version}-noble`)) {
  throw new Error('Match Dockerfile.visual to the locked Playwright version before running visual tests.');
}
const image = `vocals-visual:${version}`;
const run = (args, exitOnFailure = true) => {
  const result = spawnSync('docker', args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  const status = result.status ?? 1;
  if (exitOnFailure && status !== 0) process.exit(status);
  return status;
};
run(['build', '--platform=linux/amd64', '-f', dockerfile, '-t', image, '.']);
const mounts = [
  ['e2e/visual-snapshots', '/app/frontend/e2e/visual-snapshots'],
  ['test-results/visual', '/app/frontend/test-results/visual'],
  ['playwright-report/visual', '/app/frontend/playwright-report/visual'],
];
const arguments_ = ['run', '--rm', '--platform=linux/amd64', '--ipc=host', '-e', `CI=${process.env.CI ?? ''}`];
for (const [host, container] of mounts) {
  const path = resolve(frontend, host);
  await mkdir(path, { recursive: true });
  arguments_.push('--mount', `type=bind,source=${path},target=${container}`);
}
const status = run([...arguments_, image, ...process.argv.slice(2)], false);
// Keep private diagnostic modes while restoring each bind mount's original
// owner. Container-visible ownership also works with rootless/userns Docker.
const ownershipStatus = run([
  ...arguments_, '--entrypoint', 'sh', image, '-c',
  'for path do chown -hR --reference="$path" "$path" || exit; done',
  'artifact-owner', ...mounts.map(([, container]) => container),
], false);
process.exit(status || ownershipStatus);
