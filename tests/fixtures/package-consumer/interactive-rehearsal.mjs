import assert from 'node:assert/strict';
import { Keypair, Transaction } from '@stellar/stellar-sdk';
import { MockKycVerificationProvider } from 'anchor-kit';
import { createExampleApp } from './example-app.ts';

const serverKey = Keypair.random();
const wallet = Keypair.random();
process.env.SEP10_SIGNING_KEY = serverKey.secret();
process.env.DISTRIBUTION_ACCOUNT_SECRET = Keypair.random().secret();
process.env.DATABASE_URL = 'file::memory:';
process.env.WATCHERS_ENABLED = 'false';
process.env.INTERACTIVE_DOMAIN = 'https://anchor.example';
const runtime = await createExampleApp({
  kycRequired: { USDC: ['email_address'] },
  kycVerificationProvider: new MockKycVerificationProvider(),
});
const server = runtime.app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => {
  if (server.listening) resolve();
  else {
    server.once('listening', resolve);
    server.once('error', reject);
  }
});
try {
  const origin = 'http://127.0.0.1:' + server.address().port;
  const challengeResponse = await fetch(
    origin + '/anchor/auth/challenge?account=' + wallet.publicKey(),
  );
  assert.equal(challengeResponse.status, 200);
  const challenge = await challengeResponse.json();
  const signed = new Transaction(challenge.challenge, challenge.network_passphrase);
  signed.sign(wallet);
  const auth = await fetch(origin + '/anchor/auth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: wallet.publicKey(), challenge: signed.toXDR() }),
  });
  assert.equal(auth.status, 200);
  const { token } = await auth.json();
  const deposit = await fetch(origin + '/anchor/transactions/deposit/interactive', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ asset_code: 'USDC', amount: '5' }),
  });
  assert.equal(deposit.status, 200);
  const response = await deposit.json();
  const link = new URL(response.url);
  const page = await fetch(origin + link.pathname + link.search);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Deposit details/);
  const session = link.searchParams.get('token');
  assert.ok(session);
  const state = await fetch(
    origin + '/anchor/interactive/deposit/' + encodeURIComponent(response.id),
    {
      headers: { authorization: 'Bearer ' + session },
    },
  );
  assert.equal(state.status, 200);
  const data = await state.json();
  assert.equal(data.transaction.id, response.id);
  assert.deepEqual(data.required_fields, ['email_address']);
} finally {
  await runtime.shutdown();
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}
