import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';

const [baseline, candidate] = process.argv.slice(2).map((path) => resolve(path));
if (!process.env.DATABASE_URL || !baseline || !candidate) {
  throw new Error('Provide DATABASE_URL and two packed SDK tarballs');
}
const schema = 'rollout_' + randomUUID().replaceAll('-', '');
const temp = await mkdtemp(join(tmpdir(), 'anchor-rollout-'));
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
let created = false;
const provenance = async (path) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
const run = (command, args, cwd, env = process.env) =>
  execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Each consumer loads its own installed SDK and reads the same synthetic row.
const consumer = `
import { createAnchor } from 'anchor-kit';
import pg from 'pg';
const key = 'SAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC5MY';
const schema = process.env.ROLLOUT_SCHEMA;
if (!/^rollout_[a-f0-9]+$/.test(schema)) throw new Error('Invalid schema');
const anchor = createAnchor({
  network: { network: 'testnet' },
  server: { homeDomain: 'anchor.example.com', interactiveDomain: 'https://anchor.example.com' },
  security: { sep10SigningKey: key, interactiveJwtSecret: 'rollout-rehearsal-secret', distributionAccountSecret: key },
  assets: { assets: [{ code: 'USDC', issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5' }] },
  framework: { database: { provider: 'postgres', url: process.env.DATABASE_URL, schema }, watchers: { enabled: false } },
});
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await anchor.init();
  await db.connect();
  const migrations = await db.query('SELECT name FROM "' + schema + '".anchor_kit_migrations ORDER BY name');
  if (process.env.SEED === 'yes') {
    await db.query('INSERT INTO "' + schema + '".interactive_transactions (id, account, kind, asset_code, amount, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,now(),now())',
      ['rollout-fixture', 'synthetic', 'deposit', 'USDC', '1', 'incomplete']);
  }
  const read = await db.query('SELECT id, amount, status FROM "' + schema + '".interactive_transactions WHERE id = $1', ['rollout-fixture']);
  if (read.rows.length !== 1 || read.rows[0].amount !== '1') throw new Error('Reader failed');
  console.log(JSON.stringify({ migrations: migrations.rows.map((row) => row.name), read: read.rows[0] }));
} finally {
  await db.end();
  await anchor.shutdown();
}
`;

try {
  await client.connect();
  await client.query('CREATE SCHEMA "' + schema + '"');
  created = true;
  const { mkdir, writeFile } = await import('node:fs/promises');
  const dirs = [join(temp, 'baseline'), join(temp, 'candidate')];
  const versions = [];
  for (const [index, archive] of [baseline, candidate].entries()) {
    await mkdir(dirs[index]);
    run(
      'npm',
      ['install', '--ignore-scripts', '--no-audit', '--no-fund', archive, 'pg'],
      dirs[index],
    );
    await writeFile(join(dirs[index], 'consumer.mjs'), consumer);
    const pkg = JSON.parse(
      await readFile(join(dirs[index], 'node_modules/anchor-kit/package.json'), 'utf8'),
    );
    versions.push({ version: pkg.version, sha256: await provenance(archive) });
  }
  if (versions[0].version === versions[1].version)
    throw new Error('Use two different SDK versions');
  const read = (index, seed = false) =>
    JSON.parse(
      run(process.execPath, ['consumer.mjs'], dirs[index], {
        ...process.env,
        ROLLOUT_SCHEMA: schema,
        SEED: seed ? 'yes' : 'no',
      })
        .trim()
        .split('\n')
        .at(-1),
    );
  const before = read(0, true);
  const upgraded = read(1);
  const after = read(0);
  if (
    !before.migrations.every((id) => upgraded.migrations.includes(id)) ||
    upgraded.migrations.length <= before.migrations.length
  ) {
    throw new Error('Candidate must add migrations without removing baseline migrations');
  }
  console.log(JSON.stringify({ versions, before, upgraded, baselineAfterUpgrade: after }, null, 2));
} finally {
  try {
    if (created) await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
  } finally {
    await client.end();
    await rm(temp, { recursive: true, force: true });
  }
}
