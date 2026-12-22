import { expect, it } from 'bun:test';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { LocalKeypairSigner } from '../../src/services/stellar-signer.ts';

it('adds a valid signature without changing the transaction body', async () => {
  const source = Keypair.random();
  const destination = Keypair.random();
  const unsigned = new TransactionBuilder(new Account(source.publicKey(), '12'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: destination.publicKey(),
        asset: Asset.native(),
        amount: '1',
      }),
    )
    .setTimeout(60)
    .build();
  const signed = new Transaction(
    await new LocalKeypairSigner(source.secret()).signTransaction(
      unsigned.toXDR(),
      Networks.TESTNET,
    ),
    Networks.TESTNET,
  );
  expect(signed.hash().toString('hex')).toBe(unsigned.hash().toString('hex'));
  expect(signed.operations).toEqual(unsigned.operations);
  expect(signed.timeBounds).toEqual(unsigned.timeBounds);
  expect(source.verify(signed.hash(), signed.signatures[0].signature())).toBe(true);
});
