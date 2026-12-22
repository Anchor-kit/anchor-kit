import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const composeFile = fileURLToPath(new URL('../compose.yaml', import.meta.url));
const smokeScript = fileURLToPath(new URL('./check-node-postgres-package.mjs', import.meta.url));
const port = process.env.ANCHOR_REHEARSAL_DB_PORT ?? '5433';
const databaseUrl =
  process.env.REHEARSAL_DATABASE_URL ??
  `postgres://anchor:anchor@127.0.0.1:${port}/anchor_kit_rehearsal`;

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed`);
  }
}

function compose(...args) {
  run('docker', ['compose', '-f', composeFile, ...args]);
}

const command = process.argv[2] ?? 'up';

if (command === 'up') {
  compose('up', '-d', '--wait');
  console.log(`Rehearsal database is ready: ${databaseUrl}`);
} else if (command === 'down') {
  compose('down');
} else if (command === 'reset') {
  compose('down', '-v');
  compose('up', '-d', '--wait');
  console.log(`Rehearsal database is ready: ${databaseUrl}`);
} else if (command === 'migrate') {
  if (!existsSync(new URL('../dist/index.js', import.meta.url))) {
    throw new Error('Run "bun run build" before the installed SDK migration check');
  }
  run(process.execPath, [smokeScript], { ...process.env, DATABASE_URL: databaseUrl });
} else {
  throw new Error('Usage: node scripts/rehearse-installed-database.mjs <up|down|reset|migrate>');
}
