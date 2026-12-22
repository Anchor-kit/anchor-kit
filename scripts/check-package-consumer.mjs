import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = resolve(root, 'tests/fixtures/package-consumer');
const tempDir = mkdtempSync(join(tmpdir(), 'anchor-kit-consumer-'));

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });

  if (result.status !== 0) {
    throw new Error(`${command} failed:\n${result.stdout}${result.stderr}`);
  }

  return result.stdout;
}

try {
  run('npm', ['pack', '--pack-destination', tempDir], root);
  const packageArchive = readdirSync(tempDir).find((name) => name.endsWith('.tgz'));
  if (!packageArchive) {
    throw new Error('npm pack did not create an anchor-kit package archive');
  }

  for (const entry of readdirSync(fixture)) {
    cpSync(join(fixture, entry), join(tempDir, entry), { recursive: true });
  }
  run(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      join(tempDir, packageArchive),
      'typescript-58@npm:typescript@5.8.3',
      'typescript-59@npm:typescript@5.9.3',
      '@types/node@^22',
    ],
    tempDir,
  );
  for (const version of ['58', '59']) {
    run(
      process.execPath,
      [`node_modules/typescript-${version}/bin/tsc`, '--project', 'tsconfig.json'],
      tempDir,
    );
    console.log(`PASS: TypeScript ${version} resolves the package declarations`);
  }
  run('node', ['consumer-runtime.mjs'], tempDir);
  const example = readFileSync(resolve(root, 'example/express-app.ts'), 'utf8')
    .replace("from '../src/index.ts'", "from 'anchor-kit'")
    .replace("from '../src/runtime/interfaces.ts'", "from 'anchor-kit'");
  writeFileSync(join(tempDir, 'example-app.ts'), example);
  run('bun', ['run', 'interactive-rehearsal.mjs'], tempDir);
  console.log('PASS: a clean external consumer imports and calls the public client');
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
