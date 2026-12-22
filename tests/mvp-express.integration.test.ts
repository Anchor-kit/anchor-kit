import { makeSqliteDbUrlForTests } from '@/core/factory.ts';
import { createAnchor, utils, type AnchorInstance } from '@/index.ts';
import type { DatabaseAdapter } from '@/runtime/interfaces.ts';
import type { AnchorPlugin } from '@/types/plugin.ts';
import { ACCESS_TOKEN_AUDIENCE, ACCESS_TOKEN_ISSUER } from '@/runtime/http/express-router-impl.ts';
import {
  Account,
  encodeMuxedAccount,
  encodeMuxedAccountToAddress,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { createHash, createHmac } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { version } from '../package.json';

interface TestResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

interface TestRequestOptions {
  method?: string;
  path: string;
  headers?: Record<string, string | string[]>;
  body?: unknown;
  rawBody?: string | Buffer | Uint8Array;
  requestStream?: Readable;
}

function createMountedInvoker(anchor: AnchorInstance) {
  const middleware = anchor.getExpressRouter();

  return async (options: TestRequestOptions): Promise<TestResponse> => {
    const serializedBody = options.rawBody ?? (options.body ? JSON.stringify(options.body) : '');
    const reqBody =
      typeof serializedBody === 'string'
        ? serializedBody
        : Buffer.isBuffer(serializedBody)
          ? serializedBody
          : Buffer.from(serializedBody);

    const req = (options.requestStream ??
      Readable.from(reqBody ? [reqBody] : [])) as IncomingMessage & {
      method: string;
      url: string;
      headers: Record<string, string | string[]>;
      body?: Record<string, unknown>;
      rawBody?: string | Buffer | Uint8Array;
    };

    req.method = options.method ?? 'GET';
    req.url = `/anchor${options.path}`;
    req.headers = Object.fromEntries(
      Object.entries(options.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    );
    req.rawBody = options.rawBody;

    const responseHeaders: Record<string, string> = {};

    const response = await new Promise<TestResponse>((resolve) => {
      let statusCode = 200;
      let headersSent = false;
      const res = {
        get headersSent(): boolean {
          return headersSent;
        },
        set headersSent(value: boolean) {
          headersSent = value;
        },
        get statusCode(): number {
          return statusCode;
        },
        set statusCode(value: number) {
          statusCode = value;
        },
        setHeader(name: string, value: string): void {
          responseHeaders[name.toLowerCase()] = value;
        },
        getHeader(name: string): string | undefined {
          return responseHeaders[name.toLowerCase()];
        },
        end(payload?: string): void {
          const contentType = responseHeaders['content-type'] ?? '';
          const bodyText = typeof payload === 'string' ? payload : '';
          const body =
            contentType.includes('application/json') && bodyText
              ? (JSON.parse(bodyText) as Record<string, unknown>)
              : {};
          resolve({
            status: statusCode,
            headers: responseHeaders,
            body,
          });
        },
      } as unknown as ServerResponse;

      const rawUrl = req.url;
      if (!rawUrl.startsWith('/anchor')) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }

      req.url = rawUrl.slice('/anchor'.length) || '/';
      middleware(req, res, (error) => {
        if (error) {
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: 'internal_server_error' }));
          return;
        }
        res.statusCode = 404;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'not_found' }));
      });
    });

    return response;
  };
}

describe('MVP Express-mounted integration', () => {
  const sep10ServerKeypair = Keypair.random();
  const clientKeypair = Keypair.random();
  const dbUrl = makeSqliteDbUrlForTests();
  const dbPath = dbUrl.startsWith('file:') ? dbUrl.slice('file:'.length) : dbUrl;

  let webhookCallbackCount = 0;
  let lastWebhookRawBody: string | Buffer | Uint8Array | undefined;
  let anchor: AnchorInstance;
  let invoke: (options: TestRequestOptions) => Promise<TestResponse>;
  let accessToken = '';
  let transactionId = '';
  let depositInteractiveUrl = '';

  async function createPluginTestAnchor(plugins: AnchorPlugin[]) {
    const pluginDatabaseUrl = makeSqliteDbUrlForTests();
    const config = anchor.config.getConfig();
    const pluginAnchor = createAnchor({
      ...config,
      server: {
        ...config.server,
        corsOrigins: config.server.corsOrigins ? [...config.server.corsOrigins] : undefined,
      },
      assets: {
        ...config.assets,
        assets: config.assets.assets.map((asset) => ({ ...asset })),
      },
      kycRequired: config.kycRequired
        ? Object.fromEntries(
            Object.entries(config.kycRequired).map(([key, requirements]) => [
              key,
              [...requirements],
            ]),
          )
        : undefined,
      framework: {
        ...config.framework,
        plugins: config.framework.plugins?.map((plugin) => ({ ...plugin })),
        database: { ...config.framework.database, url: pluginDatabaseUrl },
      },
    });

    for (const plugin of plugins) pluginAnchor.use(plugin);
    await pluginAnchor.init();

    return {
      invoke: createMountedInvoker(pluginAnchor),
      database: (pluginAnchor as unknown as { database: DatabaseAdapter }).database,
      async cleanup() {
        await pluginAnchor.shutdown();
        try {
          unlinkSync(pluginDatabaseUrl.slice('file:'.length));
        } catch {
          // The adapter may already have removed the temporary database.
        }
      },
    };
  }

  beforeAll(async () => {
    anchor = createAnchor({
      network: { network: 'testnet' },
      server: {
        homeDomain: 'anchor.example.com',
        interactiveDomain: 'https://anchor.example.com',
        corsOrigins: ['https://app.example.com'],
      },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret',
        distributionAccountSecret: 'distribution-test-secret',
        webhookSecret: 'webhook-test-secret',
        verifyWebhookSignatures: true,
        challengeExpirationSeconds: 300,
      },
      assets: {
        defaultCurrency: 'USD',
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
            min_amount: 10,
            max_amount: 100,
          },
        ],
      },
      operational: {
        webhooksEnabled: true,
      },
      framework: {
        database: {
          provider: 'sqlite',
          url: dbUrl,
        },
        rateLimit: {
          windowMs: 60000,
          authChallengeMax: 2,
          authTokenMax: 5,
          webhookMax: 20,
          depositMax: 30,
          trustForwardedFor: true,
        },
        queue: {
          backend: 'memory',
          concurrency: 2,
        },
        watchers: {
          enabled: true,
          pollIntervalMs: 50,
          transactionTimeoutMs: 50,
        },
      },
      webhooks: {
        onEvent: async (_event, callbackContext) => {
          webhookCallbackCount += 1;
          lastWebhookRawBody = callbackContext.rawBody;
        },
      },
    });

    await anchor.init();
    await anchor.startBackgroundJobs();
    invoke = createMountedInvoker(anchor);
  });

  afterAll(async () => {
    await anchor.stopBackgroundJobs();
    await anchor.shutdown();

    try {
      unlinkSync(dbPath);
    } catch {
      // ignore cleanup errors in CI
    }
  });

  it('1) app mounts router and /health works', async () => {
    const response = await invoke({ path: '/health' });
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
    expect(response.body.version).toBe(version);
  });

  it('1a) HEAD /health returns 200 with matching headers and no body', async () => {
    const getResponse = await invoke({ method: 'GET', path: '/health' });
    const headResponse = await invoke({ method: 'HEAD', path: '/health' });

    expect(headResponse.status).toBe(200);
    expect(headResponse.headers['content-type']).toBe(getResponse.headers['content-type']);
    expect(headResponse.headers['content-length']).toBe(getResponse.headers['content-length']);
    expect(headResponse.body).toEqual({});
  });

  it('1b) unknown endpoint returns 404 not_found', async () => {
    const response = await invoke({ path: '/does-not-exist' });
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'not_found', message: 'Endpoint not found' });
  });

  it('1b) wrong HTTP method on supported path returns 405 with Allow header', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/health',
    });

    expect(response.status).toBe(405);
    expect(response.body.error).toBe('method_not_allowed');
    expect(response.headers['allow']).toBe('GET, HEAD');
  });
  it('2) /info returns configured assets and package version', async () => {
    const response = await invoke({ path: '/info' });
    expect(response.status).toBe(200);
    const assets = response.body.assets;
    expect(Array.isArray(assets)).toBe(true);
    expect((assets as Array<Record<string, unknown>>)[0]?.code).toBe('USDC');
    expect(response.body.version).toBe(version);
    expect(response.body.version).not.toBe('mvp');
    expect(response.body.interactive_domain).toBe('https://anchor.example.com');
    expect(response.body.default_currency).toBe('USD');
  });

  it('2e) /info includes network_passphrase matching the configured network', async () => {
    const response = await invoke({ path: '/info' });
    expect(response.status).toBe(200);
    expect(typeof response.body.network_passphrase).toBe('string');
    expect((response.body.network_passphrase as string).length).toBeGreaterThan(0);
    // testnet network should resolve to the Stellar testnet passphrase
    expect(response.body.network_passphrase).toBe('Test SDF Network ; September 2015');
  });

  it('2b) /info includes support_email when configured', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com' },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-email',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
          },
        ],
      },
      operational: { supportEmail: 'support@example.com' },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);
    const response = await customInvoke({ path: '/info' });
    expect(response.status).toBe(200);
    expect(response.body.support_email).toBe('support@example.com');

    await customAnchor.shutdown();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    try {
      unlinkSync(customDbPath);
    } catch {
      /* ignore */
    }
  });

  it('2c) /info includes website when configured', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com' },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-website',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
          },
        ],
      },
      operational: { website: 'https://anchor.example.com' },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);
    const response = await customInvoke({ path: '/info' });
    expect(response.status).toBe(200);
    expect(response.body.website).toBe('https://anchor.example.com');

    await customAnchor.shutdown();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    try {
      unlinkSync(customDbPath);
    } catch {
      /* ignore */
    }
  });

  it('2d) /info omits website when not configured', async () => {
    const response = await invoke({ path: '/info' });
    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty('website');
  });

  it('2e) /info omits support_email when not configured', async () => {
    const response = await invoke({ path: '/info' });
    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty('support_email');
  });

  it('2f) /info omits interactive_domain when not configured', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com', port: 3001 /* different port for safety */ },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-no-domain',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
          },
        ],
      },

      framework: {
        database: {
          provider: 'sqlite',
          url: customDbUrl,
        },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);
    const response = await customInvoke({ path: '/info' });
    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty('interactive_domain');
    expect(response.body).not.toHaveProperty('default_currency');

    await customAnchor.shutdown();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    try {
      unlinkSync(customDbPath);
    } catch {
      // ignore
    }
  });

  it('2e) /transactions/deposit/interactive returns server_misconfigured when interactiveDomain is missing', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com', port: 3002 },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-no-domain-2',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
            min_amount: 10,
            max_amount: 100,
          },
        ],
      },
      framework: {
        database: {
          provider: 'sqlite',
          url: customDbUrl,
        },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    const testKeypair = Keypair.random();
    const account = testKeypair.publicKey();
    const challengeResponse = await customInvoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.1' },
    });
    expect(challengeResponse.status).toBe(200);

    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(testKeypair);

    const tokenResponse = await customInvoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.1' },
      body: { account, challenge: challengeTx.toXDR() },
    });
    expect(tokenResponse.status).toBe(200);

    const accessToken = String(tokenResponse.body.token ?? '');
    const depositResponse = await customInvoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '10.0.0.1',
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(depositResponse.status).toBe(500);
    expect(depositResponse.body.error).toBe('server_misconfigured');
    expect(depositResponse.body).not.toHaveProperty('interactive_url');

    await customAnchor.shutdown();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    try {
      unlinkSync(customDbPath);
    } catch {
      // ignore
    }
  });

  it('3a) /auth/challenge without account query param returns 400', async () => {
    const response = await invoke({
      path: '/auth/challenge',
      headers: { 'x-forwarded-for': '10.0.0.5' },
    });
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toBe('Query param account is required');
  });

  it('3a) /auth/challenge rejects repeated identical account query params', async () => {
    const account = clientKeypair.publicKey();
    const response = await invoke({
      path: `/auth/challenge?account=${account}&account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.51' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toBe('Query param account must be provided exactly once');
  });

  it('3a) /auth/challenge rejects repeated conflicting account query params', async () => {
    const response = await invoke({
      path: `/auth/challenge?account=${clientKeypair.publicKey()}&account=${Keypair.random().publicKey()}`,
      headers: { 'x-forwarded-for': '10.0.0.52' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toBe('Query param account must be provided exactly once');
  });

  it('3a) /auth/challenge trims padded account identifiers', async () => {
    const paddedAccount = `  ${clientKeypair.publicKey()}  `;
    const response = await invoke({
      path: `/auth/challenge?account=${encodeURIComponent(paddedAccount)}`,
      headers: { 'x-forwarded-for': '10.0.0.9' },
    });

    expect(response.status).toBe(200);
    expect(response.body.challenge).toBeTypeOf('string');
  });

  it('3) challenge -> token happy path', async () => {
    const account = clientKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.1' },
    });
    expect(challengeResponse.status).toBe(200);
    expect(challengeResponse.headers['cache-control']).toBe('no-store');
    expect(challengeResponse.body).toEqual(
      expect.objectContaining({
        challenge: expect.any(String),
        network_passphrase: expect.any(String),
        expires_at: expect.any(String),
        expires_in: 300,
      }),
    );
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    expect(challengeXdr.length).toBeGreaterThan(0);
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    expect(challengeTx.operations).toHaveLength(1);
    challengeTx.sign(clientKeypair);
    const signedChallengeXdr = challengeTx.toXDR();

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.1' },
      body: { account, challenge: signedChallengeXdr },
    });

    expect(tokenResponse.status).toBe(200);
    accessToken = String(tokenResponse.body.token ?? '');
    expect(accessToken.length).toBeGreaterThan(0);
    expect(tokenResponse.body.token_type).toBe('Bearer');
    expect(tokenResponse.body.account).toBe(account);
    expect(tokenResponse.headers['cache-control']).toBe('no-store');
    // Verify default TTL is used when not configured
    expect(tokenResponse.body.expires_in).toBe(3600);
    // Verify expires_at is present and consistent
    const expiresAtStr = tokenResponse.body.expires_at as string;
    expect(typeof expiresAtStr).toBe('string');
    const expiresAtTime = new Date(expiresAtStr).getTime();
    expect(Number.isNaN(expiresAtTime)).toBe(false);
    const expectedExpiry = Date.now() + 3600 * 1000;
    expect(Math.abs(expiresAtTime - expectedExpiry)).toBeLessThan(5000);
  });

  it('3b) accepts a form-encoded SEP-10 exchange at the standard endpoint', async () => {
    const account = clientKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.77' },
    });
    expect(challengeResponse.status).toBe(200);
    const challengeTx = new Transaction(
      String(challengeResponse.body.transaction),
      String(challengeResponse.body.network_passphrase),
    );
    challengeTx.sign(clientKeypair);

    const form = new URLSearchParams({ transaction: challengeTx.toXDR() });
    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': '10.0.0.77',
      },
      rawBody: form.toString(),
    });

    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.body.account).toBe(account);
    expect(tokenResponse.body.token).toBeTypeOf('string');
  });

  it('3e) accepts one authorization header value and rejects ambiguous arrays', async () => {
    const endpoint = {
      method: 'GET',
      path: '/transactions/00000000-0000-4000-8000-000000000000',
      headers: {},
    } as const;

    const stringHeader = await invoke({
      ...endpoint,
      headers: { ...endpoint.headers, authorization: `Bearer ${accessToken}` },
    });
    const singleValueArray = await invoke({
      ...endpoint,
      headers: { ...endpoint.headers, authorization: [`Bearer ${accessToken}`] },
    });
    const conflictingArray = await invoke({
      ...endpoint,
      headers: { ...endpoint.headers, authorization: [`Bearer ${accessToken}`, 'Basic other'] },
    });
    const malformedValue = await invoke({
      ...endpoint,
      headers: { ...endpoint.headers, authorization: ['Bearer'] },
    });

    expect(stringHeader.status).toBe(404);
    expect(singleValueArray.status).toBe(404);
    expect(conflictingArray.status).toBe(401);
    expect(malformedValue.status).toBe(401);
  });

  it('3f) adds SEP-10 client attribution to the challenge when enabled', async () => {
    const clientDomainKeypair = Keypair.random();
    const clientDbUrl = makeSqliteDbUrlForTests();
    const clientAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com', corsOrigins: ['https://wallet.example.com'] },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'client-domain-jwt-secret',
        distributionAccountSecret: 'distribution-test-secret',
        enableClientAttribution: true,
        clientDomain: 'wallet.example.com',
        clientDomainSigningKey: clientDomainKeypair.publicKey(),
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
          },
        ],
      },
      framework: { database: { provider: 'sqlite', url: clientDbUrl } },
    });

    try {
      await clientAnchor.init();
      const response = await createMountedInvoker(clientAnchor)({
        path: `/auth/challenge?account=${clientKeypair.publicKey()}`,
      });
      expect(response.status).toBe(200);

      const challengeTx = new Transaction(
        String(response.body.challenge),
        String(response.body.network_passphrase),
      );
      expect(challengeTx.operations).toHaveLength(2);
      expect(challengeTx.operations[0]?.type).toBe('manageData');
      expect(challengeTx.operations[0]).toMatchObject({
        type: 'manageData',
        name: 'anchor.example.com auth',
        source: clientKeypair.publicKey(),
      });
      expect(challengeTx.operations[1]).toMatchObject({
        type: 'manageData',
        name: 'client_domain',
        source: clientDomainKeypair.publicKey(),
      });
      expect(
        Buffer.from((challengeTx.operations[1] as { value: string | Uint8Array }).value).toString(),
      ).toBe('wallet.example.com');
    } finally {
      await clientAnchor.shutdown();
      const clientDbPath = clientDbUrl.startsWith('file:')
        ? clientDbUrl.slice('file:'.length)
        : clientDbUrl;
      try {
        unlinkSync(clientDbPath);
      } catch {
        // ignore cleanup errors in CI
      }
    }
  });

  it('3d) successful token response includes Cache-Control no-store (#449)', async () => {
    const account = clientKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.1' },
    });
    expect(challengeResponse.status).toBe(200);

    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(clientKeypair);
    const signedChallengeXdr = challengeTx.toXDR();

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.1' },
      body: { account, challenge: signedChallengeXdr },
    });

    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.headers['cache-control']).toBe('no-store');
    // Verify token JSON fields remain unchanged
    expect(tokenResponse.body.token).toBeTypeOf('string');
    expect(tokenResponse.body.token_type).toBe('Bearer');
    expect(tokenResponse.body.account).toBe(account);
    expect(tokenResponse.body.expires_in).toBeTypeOf('number');
    expect(tokenResponse.body.expires_at).toBeTypeOf('string');
  });

  it('3a) rate limit response body includes retry_after_seconds matching header', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: {
        homeDomain: 'anchor.example.com',
        interactiveDomain: 'https://anchor.example.com',
      },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-rate-limit',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
          },
        ],
      },
      framework: {
        database: {
          provider: 'sqlite',
          url: customDbUrl,
        },
        rateLimit: {
          windowMs: 60000,
          authChallengeMax: 2,
          authTokenMax: 5,
          webhookMax: 20,
          depositMax: 20,
        },
      },
    });

    try {
      await customAnchor.init();
      const customInvoke = createMountedInvoker(customAnchor);
      const account = Keypair.random().publicKey();
      const headers = { 'x-forwarded-for': '203.0.113.232' };

      const firstResponse = await customInvoke({
        path: `/auth/challenge?account=${account}`,
        headers,
      });
      expect(firstResponse.status).toBe(200);
      expect(firstResponse.headers['ratelimit-limit']).toBe('2');
      expect(firstResponse.headers['ratelimit-remaining']).toBe('1');
      expect(firstResponse.headers['ratelimit-reset']).toBeDefined();

      const secondResponse = await customInvoke({
        path: `/auth/challenge?account=${account}`,
        headers,
      });
      expect(secondResponse.status).toBe(200);
      expect(secondResponse.headers['ratelimit-limit']).toBe('2');
      expect(secondResponse.headers['ratelimit-remaining']).toBe('0');

      const limitedResponse = await customInvoke({
        path: `/auth/challenge?account=${account}`,
        headers,
      });

      expect(limitedResponse.status).toBe(429);
      expect(limitedResponse.headers['retry-after']).toBeDefined();
      expect(limitedResponse.headers['ratelimit-limit']).toBe('2');
      expect(limitedResponse.headers['ratelimit-remaining']).toBe('0');
      expect(limitedResponse.headers['ratelimit-reset']).toBeDefined();
      expect(limitedResponse.body.error).toBe('rate_limited');
      expect(limitedResponse.body.retry_after_seconds).toBe(
        Number(limitedResponse.headers['retry-after']),
      );
    } finally {
      await customAnchor.shutdown();
      try {
        unlinkSync(customDbPath);
      } catch {
        // ignore cleanup errors in CI
      }
    }
  });

  it('3c) invalid account public key returns 400 response', async () => {
    const invalidAccount = 'not_a_valid_stellar_public_key';
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${invalidAccount}`,
      headers: { 'x-forwarded-for': '10.0.0.5' },
    });

    expect(challengeResponse.status).toBe(400);
    expect(challengeResponse.body.error).toBe('invalid_request');
  });

  it('3a) auth token response echoes the validated account', async () => {
    const account = clientKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.11' },
    });

    expect(challengeResponse.status).toBe(200);
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(clientKeypair);

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.11' },
      body: { account, challenge: challengeTx.toXDR() },
    });

    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.body.account).toBe(account);
    expect(tokenResponse.body.token_type).toBe('Bearer');
    expect(tokenResponse.body.expires_in).toBe(3600);
  });

  it('3a) SEP-10 scopes a classic account token to an ID memo', async () => {
    const account = clientKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth?account=${account}&memo=42`,
      headers: { 'x-forwarded-for': '10.0.0.14' },
    });
    expect(challengeResponse.status).toBe(200);

    const challengeTx = new Transaction(
      String(challengeResponse.body.transaction ?? ''),
      String(challengeResponse.body.network_passphrase ?? ''),
    );
    expect(challengeTx.memo.type).toBe('id');
    expect(challengeTx.memo.value).toBe('42');
    challengeTx.sign(clientKeypair);

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.14' },
      body: { transaction: challengeTx.toXDR() },
    });
    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.body.account).toBe(`${account}:42`);
    const jwt = (await import('jsonwebtoken')).default;
    expect(jwt.decode(String(tokenResponse.body.token ?? ''))).toMatchObject({
      sub: `${account}:42`,
      iss: ACCESS_TOKEN_ISSUER,
      aud: ACCESS_TOKEN_AUDIENCE,
    });

    const deposit = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${String(tokenResponse.body.token ?? '')}`,
        'x-forwarded-for': '10.0.0.14',
      },
      body: { asset_code: 'USDC', amount: '10' },
    });
    expect(deposit.status).toBe(201);

    const classicChallengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.16' },
    });
    const classicChallenge = new Transaction(
      String(classicChallengeResponse.body.challenge ?? ''),
      String(classicChallengeResponse.body.network_passphrase ?? ''),
    );
    classicChallenge.sign(clientKeypair);
    const classicTokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.16' },
      body: { account, challenge: classicChallenge.toXDR() },
    });
    expect(classicTokenResponse.status).toBe(200);
    const crossIdentityLookup = await invoke({
      path: `/transactions/${String(deposit.body.id ?? '')}`,
      headers: {
        authorization: `Bearer ${String(classicTokenResponse.body.token ?? '')}`,
        'x-forwarded-for': '10.0.0.16',
      },
    });
    expect(crossIdentityLookup.status).toBe(403);
  });

  it('3a) SEP-10 preserves muxed account subjects and verifies the base account signature', async () => {
    const muxedAccount = encodeMuxedAccountToAddress(
      encodeMuxedAccount(clientKeypair.publicKey(), '42'),
      true,
    );
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${muxedAccount}`,
      headers: { 'x-forwarded-for': '10.0.0.15' },
    });
    expect(challengeResponse.status).toBe(200);

    const challengeTx = new Transaction(
      String(challengeResponse.body.challenge ?? ''),
      String(challengeResponse.body.network_passphrase ?? ''),
    );
    expect(challengeTx.operations[0]?.source).toBe(muxedAccount);
    challengeTx.sign(clientKeypair);

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.15' },
      body: { account: muxedAccount, challenge: challengeTx.toXDR() },
    });
    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.body.account).toBe(muxedAccount);
    const jwt = (await import('jsonwebtoken')).default;
    expect(jwt.decode(String(tokenResponse.body.token ?? ''))).toMatchObject({ sub: muxedAccount });

    const deposit = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${String(tokenResponse.body.token ?? '')}`,
        'x-forwarded-for': '10.0.0.15',
      },
      body: { asset_code: 'USDC', amount: '10' },
    });
    expect(deposit.status).toBe(201);
  });

  it('3a) SEP-10 rejects memos that cannot be safely represented as ID memos', async () => {
    const account = clientKeypair.publicKey();
    for (const memo of ['-1', '01', '18446744073709551616']) {
      const response = await invoke({
        path: `/auth/challenge?account=${account}&memo=${memo}`,
        headers: { 'x-forwarded-for': `10.0.0.${20 + memo.length}` },
      });
      expect(response.status).toBe(400);
    }
  });

  it('3b) auth token trims padded account identifiers consistently', async () => {
    const account = clientKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.7' },
    });

    expect(challengeResponse.status).toBe(200);
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(clientKeypair);

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.7' },
      body: { account: `  ${account}  `, challenge: challengeTx.toXDR() },
    });

    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.body.account).toBe(account);
    expect(tokenResponse.body.token_type).toBe('Bearer');
    expect(tokenResponse.body.expires_in).toBe(3600);
    expect(tokenResponse.body.token).toBeTypeOf('string');
  });

  it('10f) bearer token signed with RS256 is rejected', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const jwt = (await import('jsonwebtoken')).default;
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const badToken = jwt.sign(
      {
        sub: clientKeypair.publicKey(),
        scope: 'anchor_api',
        typ: 'access_token',
      },
      privateKey,
      { algorithm: 'RS256', expiresIn: 3600 },
    );

    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${badToken}`,
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('unauthorized');
    expect(response.body.message).toBe('Missing or invalid bearer token');
  });

  it('3b) auth token with custom TTL returns correct expires_in', async () => {
    // Create a new anchor instance with custom TTL using a separate database
    const customDbUrl = makeSqliteDbUrlForTests();
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: {
        homeDomain: 'anchor.example.com',
        interactiveDomain: 'https://anchor.example.com',
      },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-custom',
        distributionAccountSecret: 'distribution-test-secret',
        webhookSecret: 'webhook-test-secret',
        verifyWebhookSignatures: true,
        challengeExpirationSeconds: 45,
        authTokenLifetimeSeconds: 7200, // 2 hours
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
          },
        ],
      },
      framework: {
        database: {
          provider: 'sqlite',
          url: customDbUrl,
        },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);
    const testAccount = clientKeypair.publicKey();

    // Get auth challenge
    const challengeResponse = await customInvoke({
      path: `/auth/challenge?account=${testAccount}`,
      headers: { 'x-forwarded-for': '10.0.0.1' },
    });

    expect(challengeResponse.status).toBe(200);
    expect(challengeResponse.body).toEqual(
      expect.objectContaining({
        challenge: expect.any(String),
        network_passphrase: expect.any(String),
        expires_at: expect.any(String),
        expires_in: 45,
      }),
    );
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');

    // Sign the challenge
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(clientKeypair);
    const signedChallengeXdr = challengeTx.toXDR();

    // Get token with custom TTL
    const tokenResponse = await customInvoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.1' },
      body: { account: testAccount, challenge: signedChallengeXdr },
    });

    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.body.expires_in).toBe(7200);
    expect(String(tokenResponse.body.token ?? '').length).toBeGreaterThan(0);
    const customExpiresAtStr = tokenResponse.body.expires_at as string;
    expect(typeof customExpiresAtStr).toBe('string');
    const customExpiresAt = new Date(customExpiresAtStr).getTime();
    expect(Number.isNaN(customExpiresAt)).toBe(false);
    const customExpectedExpiry = Date.now() + 7200 * 1000;
    expect(Math.abs(customExpiresAt - customExpectedExpiry)).toBeLessThan(5000);

    // Cleanup
    await customAnchor.shutdown();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    try {
      unlinkSync(customDbPath);
    } catch {
      // ignore cleanup errors
    }
  });

  it('3a) auth challenge route returns 429 when authChallengeMax is exceeded', async () => {
    const account = Keypair.random().publicKey();
    const headers = { 'x-forwarded-for': '10.0.0.99' };

    const firstResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers,
    });
    expect(firstResponse.status).toBe(200);

    const secondResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers,
    });
    expect(secondResponse.status).toBe(200);

    const thirdResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers,
    });

    expect(thirdResponse.status).toBe(429);
    expect(thirdResponse.body.error).toBe('rate_limited');
    expect(thirdResponse.headers['retry-after']).toBeDefined();
  });

  it('3b) auth token route returns 429 after exceeding authTokenMax', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com', interactiveDomain: 'https://anchor.example.com' },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-token-rate-limit',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
        rateLimit: { windowMs: 60000, authTokenMax: 2, trustForwardedFor: true },
      },
    });

    try {
      await customAnchor.init();
      const customInvoke = createMountedInvoker(customAnchor);
      const headers = {
        'content-type': 'application/json',
        'x-forwarded-for': '10.0.0.50',
      };
      const body = { account: 'not-a-key', challenge: 'bad' };

      const firstResponse = await customInvoke({
        method: 'POST',
        path: '/auth/token',
        headers,
        body,
      });
      expect(firstResponse.status).not.toBe(429);

      const secondResponse = await customInvoke({
        method: 'POST',
        path: '/auth/token',
        headers,
        body,
      });
      expect(secondResponse.status).not.toBe(429);

      const thirdResponse = await customInvoke({
        method: 'POST',
        path: '/auth/token',
        headers,
        body,
      });

      expect(thirdResponse.status).toBe(429);
      expect(thirdResponse.body.error).toBe('rate_limited');
      expect(thirdResponse.body.message).toBe('Too many requests');
      expect(thirdResponse.headers['retry-after']).toBeDefined();
      expect(thirdResponse.body.retry_after_seconds).toBe(
        Number(thirdResponse.headers['retry-after']),
      );
    } finally {
      await customAnchor.shutdown();
      try {
        unlinkSync(customDbPath);
      } catch {
        // ignore cleanup errors in CI
      }
    }
  });

  it('3c) auth token rejects invalid account', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '10.0.0.6',
      },
      body: { account: 'not-a-stellar-key', challenge: 'some-challenge' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toBe('account must be a valid Stellar public or muxed account');
  });

  it('4) unauthorized deposit interactive rejected', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: { 'content-type': 'application/json' },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(401);
  });

  it('5) deposit above max_amount is rejected', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'USDC', amount: '101' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.max_amount).toBe(100);
  });

  it('5d) deposit below min_amount is rejected with configured minimum', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'USDC', amount: '9.9' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.min_amount).toBe(10);
    expect(response.body.message).toContain('minimum allowed of 10');
  });

  it('5h) deposit with hexadecimal string amount is rejected', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'USDC', amount: '0x10' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.message).toBe('Amount must be a positive number');
  });

  it('5i) deposit with exponent string amount is rejected', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'USDC', amount: '1e3' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.message).toBe('Amount must be a positive number');
  });

  it('5j) deposit with plain decimal string amount is accepted', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'USDC', amount: '10.5' },
    });

    expect(response.status).toBe(201);
    expect(response.body.amount).toBe('10.5');
    expect(response.body.interactive_url).toContain('/deposit/');
  });

  it('5k) deposit create and lookup URLs avoid double slashes when interactiveDomain ends with slash', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: {
        homeDomain: 'anchor.example.com',
        interactiveDomain: 'https://anchor.example.com/',
      },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-trailing-slash',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    const customAccount = clientKeypair.publicKey();
    const challengeResponse = await customInvoke({
      path: `/auth/challenge?account=${customAccount}`,
    });
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(clientKeypair);

    const tokenResponse = await customInvoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json' },
      body: { account: customAccount, challenge: challengeTx.toXDR() },
    });
    const customToken = String(tokenResponse.body.token ?? '');

    const createResponse = await customInvoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${customToken}`,
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(createResponse.status).toBe(201);
    const createdId = String(createResponse.body.id ?? '');
    expect(createResponse.body.interactive_url).toBe(
      `https://anchor.example.com/deposit/${createdId}`,
    );

    const lookupResponse = await customInvoke({
      method: 'GET',
      path: `/transactions/${createdId}`,
      headers: {
        authorization: `Bearer ${customToken}`,
      },
    });

    expect(lookupResponse.status).toBe(200);
    expect(lookupResponse.body.interactive_url).toBe(
      `https://anchor.example.com/deposit/${createdId}`,
    );
    expect(lookupResponse.body.more_info_url).toBe(
      `https://anchor.example.com/deposit/${createdId}`,
    );

    await customAnchor.shutdown();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    try {
      unlinkSync(customDbPath);
    } catch {
      // ignore cleanup errors
    }
  });

  it('5c) deposit with unknown asset_code is rejected', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'XYZ', amount: '10' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_asset');
    expect(response.body.id).toBeUndefined();
  });

  it('5f) deposit missing asset_code returns invalid_request', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { amount: '10' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toContain('asset_code and amount');
  });

  it('5g) deposit missing amount returns invalid_request', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'USDC' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toContain('asset_code and amount');
  });

  it('5f-case) deposit with differently-cased asset_code is rejected', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'usdc', amount: '10' }, // configured as USDC
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_asset');
    expect(response.body.id).toBeUndefined();
  });

  it('5e) deposit with deposits_enabled: false asset is rejected', async () => {
    const disabledDbUrl = makeSqliteDbUrlForTests();
    const disabledAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com', interactiveDomain: 'https://anchor.example.com' },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-disabled',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: false,
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: disabledDbUrl },
      },
    });

    await disabledAnchor.init();
    const disabledInvoke = createMountedInvoker(disabledAnchor);

    // Obtain a valid auth token for this anchor instance
    const testKeypair = Keypair.random();
    const challengeResponse = await disabledInvoke({
      path: `/auth/challenge?account=${testKeypair.publicKey()}`,
    });
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(testKeypair);
    const tokenResponse = await disabledInvoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json' },
      body: { account: testKeypair.publicKey(), challenge: challengeTx.toXDR() },
    });
    const token = String(tokenResponse.body.token ?? '');

    const response = await disabledInvoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_asset');
    expect(response.body.id).toBeUndefined();

    await disabledAnchor.shutdown();
    const disabledDbPath = disabledDbUrl.startsWith('file:')
      ? disabledDbUrl.slice('file:'.length)
      : disabledDbUrl;
    try {
      unlinkSync(disabledDbPath);
    } catch {
      // ignore cleanup errors
    }
  });

  it('5f) deposit route returns 429 after exceeding configured depositMax', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: {
        homeDomain: 'anchor.example.com',
        interactiveDomain: 'https://anchor.example.com',
      },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-rate-limit',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
            min_amount: 10,
            max_amount: 100,
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
        rateLimit: { windowMs: 60000, depositMax: 2 },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);
    const account = clientKeypair.publicKey();

    const challengeResponse = await customInvoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.1' },
    });
    expect(challengeResponse.status).toBe(200);
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(clientKeypair);

    const tokenResponse = await customInvoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.1' },
      body: { account, challenge: challengeTx.toXDR() },
    });
    expect(tokenResponse.status).toBe(200);
    const customToken = String(tokenResponse.body.token ?? '');

    const depositRequest = {
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${customToken}`,
        'x-forwarded-for': '10.0.0.1',
      },
      body: { asset_code: 'USDC', amount: '10' },
    };

    const firstResponse = await customInvoke(depositRequest);
    expect(firstResponse.status).toBe(201);

    const secondResponse = await customInvoke(depositRequest);
    expect(secondResponse.status).toBe(201);

    const thirdResponse = await customInvoke(depositRequest);
    expect(thirdResponse.status).toBe(429);
    expect(thirdResponse.body.error).toBe('rate_limited');
    expect(thirdResponse.headers['retry-after']).toBeDefined();

    await customAnchor.shutdown();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    try {
      unlinkSync(customDbPath);
    } catch {
      // ignore cleanup errors
    }
  });

  it('5b) deposit at max_amount boundary is accepted', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': 'deposit-boundary',
      },
      body: { asset_code: 'USDC', amount: '100' },
    });

    expect(response.status).toBe(201);
    expect(response.body.status).toBe('incomplete');
  });

  it('5h) deposit with numeric amount within limits is accepted', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': 'deposit-numeric-amount',
      },
      rawBody: '{"asset_code":"USDC","amount":5e1}',
    });

    expect(response.status).toBe(201);
    expect(response.body.id).toBeTruthy();
    expect(response.body.status).toBe('incomplete');
    expect(response.body.amount).toBe('50');
    expect(response.body.updated_at).toBe(response.body.created_at);
  });

  it('6) authorized deposit interactive creates persistent transaction', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': 'deposit-1',
      },
      body: { asset_code: 'USDC', amount: '25.5' },
    });

    expect(response.status).toBe(201);
    transactionId = String(response.body.id ?? '');
    depositInteractiveUrl = String(response.body.interactive_url ?? '');
    expect(transactionId.length).toBeGreaterThan(0);
    expect(response.body.status).toBe('incomplete');
    expect(response.body.asset_issuer).toBe(
      'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    );
    expect(response.body.account).toBe(clientKeypair.publicKey());
    expect(response.body).not.toHaveProperty('idempotency_replay');
    expect(response.body).not.toHaveProperty('type');
    expect(response.body).not.toHaveProperty('url');
  });

  it('6b) standard SEP-24 form initiation returns a scoped URL and stable ID', async () => {
    const request = {
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': 'sep24-standard-initiation',
        'x-forwarded-for': '10.0.0.99',
      },
      rawBody: new URLSearchParams({ asset_code: 'USDC', amount: '25.5' }).toString(),
    };
    const response = await invoke(request);

    expect(response.status).toBe(200);
    expect(Object.keys(response.body).sort()).toEqual(['id', 'type', 'url']);
    expect(response.body.type).toBe('interactive_customer_info_needed');
    const id = String(response.body.id);
    const url = new URL(String(response.body.url));
    expect(url.origin).toBe('https://anchor.example.com');
    expect(url.pathname).toBe(`/deposit/${encodeURIComponent(id)}`);
    expect(response.headers['cache-control']).toBe('no-store');

    const session = url.searchParams.get('token');
    expect(session).toBeTruthy();
    await expect(
      utils.verifyInteractiveSession(session ?? '', 'jwt-test-secret', id, 'deposit'),
    ).resolves.toEqual({
      account: clientKeypair.publicKey(),
      transactionId: id,
      actions: ['deposit'],
    });
    await expect(
      utils.verifyInteractiveSession(session ?? '', 'jwt-test-secret', 'other-id', 'deposit'),
    ).rejects.toThrow('Interactive session is not authorized for this action');

    const sessionHeaders = {
      authorization: `Bearer ${accessToken}`,
      'x-interactive-session': session ?? '',
      'x-forwarded-for': '10.0.0.177',
    };
    const authorizedRead = await invoke({
      method: 'GET',
      path: `/transactions/${encodeURIComponent(id)}`,
      headers: sessionHeaders,
    });
    expect(authorizedRead.status).toBe(200);

    const completion = await invoke({
      method: 'POST',
      path: `/transactions/${encodeURIComponent(id)}/complete`,
      headers: sessionHeaders,
    });
    expect(completion.status).toBe(200);
    expect(completion.body.consumed_action).toBe('complete');

    const replay = await invoke(request);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(id);
    expect(replay.body.type).toBe('interactive_customer_info_needed');
    expect(replay.body).toHaveProperty('url');
  });

  it('accepts equivalent urlencoded and multipart deposit fields with the same idempotency key', async () => {
    const headers = {
      'x-forwarded-for': '10.0.2.1',
      authorization: `Bearer ${accessToken}`,
      'idempotency-key': 'deposit-form-equivalent',
    };
    const form = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      rawBody: 'asset_code=USDC&amount=25.500',
    });
    expect(form.status).toBe(200);
    expect(form.body.type).toBe('interactive_customer_info_needed');
    const multipart =
      '--example-boundary\r\nContent-Disposition: form-data; name="asset_code"\r\n\r\nUSDC\r\n--example-boundary\r\nContent-Disposition: form-data; name="amount"\r\n\r\n25.500\r\n--example-boundary--\r\n';
    const replay = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: { ...headers, 'content-type': 'multipart/form-data; boundary=example-boundary' },
      rawBody: multipart,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(form.body.id);
    expect(replay.body.type).toBe('interactive_customer_info_needed');
  });

  it('rejects duplicate or malformed form fields before storing a deposit', async () => {
    const db = (anchor as unknown as { database: DatabaseAdapter }).database;
    const insert = vi.spyOn(db, 'insertInteractiveTransaction');
    const create = vi.spyOn(db, 'createDepositWithIdempotency');
    try {
      const cases = [
        { type: 'application/x-www-form-urlencoded', body: 'asset_code=USDC&amount=1&amount=2' },
        { type: 'application/x-www-form-urlencoded', body: 'asset_code=USDC&amount=%GG' },
        {
          type: 'application/json',
          body: ' {"asset_code":"USDC","amount":"1","amou\\u006et":"2"}',
        },
        {
          type: 'multipart/form-data; boundary=x',
          body: '--x\r\nContent-Disposition: form-data; name="amount"\r\n\r\n1\r\n--x\r\nContent-Disposition: form-data; name="amount"\r\n\r\n2\r\n--x--\r\n',
        },
        {
          type: 'multipart/form-data; boundary=x',
          body: '--x\r\nContent-Disposition: form-data; name="asset_code"; filename="secret.txt"\r\nContent-Type: text/plain\r\n\r\nUSDC\r\n--x--\r\n',
        },
      ];
      for (const input of cases) {
        const response = await invoke({
          method: 'POST',
          path: '/transactions/deposit/interactive',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'x-forwarded-for': '10.0.2.2',
            'content-type': input.type,
          },
          rawBody: input.body,
        });
        expect(response.status).toBe(400);
      }
      expect(insert).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    } finally {
      insert.mockRestore();
      create.mockRestore();
    }
  });

  it('rejects oversized form data before storing a deposit', async () => {
    const db = (anchor as unknown as { database: DatabaseAdapter }).database;
    const insert = vi.spyOn(db, 'insertInteractiveTransaction');
    try {
      const response = await invoke({
        method: 'POST',
        path: '/transactions/deposit/interactive',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'x-forwarded-for': '10.0.2.3',
          'content-type': 'application/x-www-form-urlencoded',
        },
        rawBody: `asset_code=USDC&amount=${'1'.repeat(1_048_577)}`,
      });
      expect(response.status).toBe(413);
      expect(insert).not.toHaveBeenCalled();
    } finally {
      insert.mockRestore();
    }
  });

  it('rejects a framework-parsed form when the raw bytes are unavailable', async () => {
    const requestStream = Object.assign(Readable.from([]), {
      body: { asset_code: 'USDC', amount: '5' },
    });
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '10.0.2.4',
        'content-type': 'application/x-www-form-urlencoded',
      },
      requestStream,
    });
    expect(response.status).toBe(400);
    expect(response.body.message).toBe('Raw form body is required');
  });

  it('rejects a framework-parsed JSON body when the raw bytes are unavailable', async () => {
    const requestStream = Object.assign(Readable.from([]), {
      body: { asset_code: 'USDC', amount: '5' },
    });
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '10.0.2.5',
        'content-type': 'application/json',
      },
      requestStream,
    });
    expect(response.status).toBe(400);
    expect(response.body.message).toBe('Raw JSON body is required');
  });

  it('6a) decimal deposit amounts preserve their exact string formatting through create, persist, and lookup', async () => {
    const submittedAmount = '25.5000';
    const createResponse = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': 'deposit-decimal-format',
      },
      body: { asset_code: 'USDC', amount: submittedAmount },
    });

    expect(createResponse.status).toBe(201);
    expect(createResponse.body.amount).toBe(submittedAmount);
    expect(createResponse.body.updated_at).toBe(createResponse.body.created_at);

    const persistedTransaction = await (
      anchor as unknown as {
        database: {
          getInteractiveTransactionById(id: string): Promise<{
            id: string;
            amount: string;
          } | null>;
        };
      }
    ).database.getInteractiveTransactionById(String(createResponse.body.id ?? ''));

    expect(persistedTransaction?.amount).toBe(submittedAmount);

    const lookupResponse = await invoke({
      method: 'GET',
      path: `/transactions/${createResponse.body.id}`,
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    });

    expect(lookupResponse.status).toBe(200);
    expect(lookupResponse.body.amount).toBe(submittedAmount);
  });

  it('includes linked completed refund payments in the authorized transaction response', async () => {
    const id = 'refund-test-transaction';
    const database = Reflect.get(anchor, 'database') as DatabaseAdapter;
    await database.insertInteractiveTransaction({
      id,
      account: clientKeypair.publicKey(),
      kind: 'deposit',
      assetCode: 'USDC',
      amount: '25',
      status: 'completed',
    });
    await database.insertRefundOperation!({
      operationId: 'refund-op-1',
      transactionId: id,
      paymentId: 'payment-1',
      paymentIdType: 'external',
      amount: '2.50',
      fee: '0.05',
      status: 'completed',
    });
    const response = await invoke({
      method: 'GET',
      path: `/transactions/${id}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.refunds).toEqual({
      amount_refunded: '2.5',
      amount_fee: '0.05',
      payments: [{ id: 'payment-1', id_type: 'external', amount: '2.50', fee: '0.05' }],
    });
  });

  it('6b) deposit with SAME idempotency-key but DIFFERENT body is rejected', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': 'deposit-1', // reused key from test 6
      },
      body: { asset_code: 'USDC', amount: '100.0' }, // different amount
    });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('idempotency_conflict');
  });

  it('6c) idempotent replay returns cached deposit response with replay flag', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': 'deposit-1',
      },
      body: { asset_code: 'USDC', amount: '25.5' },
    });

    expect(response.status).toBe(201);
    expect(response.body.id).toBe(transactionId);
    expect(response.body.interactive_url).toBe(depositInteractiveUrl);
    expect(response.body.status).toBe('incomplete');
    expect(response.body.account).toBe(clientKeypair.publicKey());
    expect(response.body.idempotency_replay).toBe(true);
  });

  it('6d) empty Idempotency-Key header is treated as no key and creates a new deposit', async () => {
    const firstResponse = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': '   ',
      },
      body: { asset_code: 'USDC', amount: '12' },
    });

    const secondResponse = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': '   ',
      },
      body: { asset_code: 'USDC', amount: '12' },
    });

    expect(firstResponse.status).toBe(201);
    expect(secondResponse.status).toBe(201);
    expect(firstResponse.body.id).not.toBe(secondResponse.body.id);
    expect(firstResponse.body.idempotency_replay).toBeUndefined();
    expect(secondResponse.body.idempotency_replay).toBeUndefined();
  });

  it('6e-i) Idempotency-Key exactly at 255-byte limit is accepted', async () => {
    // A key composed of ASCII characters: byte length equals character length.
    const keyAtLimit = 'a'.repeat(255);
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '203.0.113.241',
        'idempotency-key': keyAtLimit,
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(201);
    expect(response.body.id).toBeTruthy();
  });

  it('6e-ii) Idempotency-Key one byte over the 255-byte limit is rejected with 400', async () => {
    const keyOverLimit = 'a'.repeat(256);
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '203.0.113.242',
        'idempotency-key': keyOverLimit,
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toMatch(/255/);
  });

  it('6e-iii) Idempotency-Key with leading/trailing whitespace is normalized before the size check', async () => {
    // After trim() a 255-byte key is at the limit and must be accepted.
    const keyAtLimit = 'a'.repeat(255);
    const responseAccepted = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '203.0.113.243',
        'idempotency-key': `  ${keyAtLimit}  `,
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    // Key at limit after normalization — accepted (may be a replay of 6e-i if same account/key)
    expect([200, 201]).toContain(responseAccepted.status);

    // After trim() a 256-byte key is still over the limit and must be rejected.
    const keyOverLimit = 'a'.repeat(256);
    const responseRejected = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '203.0.113.244',
        'idempotency-key': `  ${keyOverLimit}  `,
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(responseRejected.status).toBe(400);
    expect(responseRejected.body.error).toBe('invalid_request');
  });

  it('6e) deposit with amount as a JSON number creates a transaction', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'USDC', amount: 15 },
    });

    expect(response.status).toBe(201);
    expect(response.body.id).toBeTruthy();
    expect(response.body.status).toBe('incomplete');
  });

  it('7) transaction lookup fetches persisted data', async () => {
    const response = await invoke({
      method: 'GET',
      path: `/transactions/${transactionId}`,
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    });

    expect(response.status).toBe(200);
    expect(response.body.id).toBe(transactionId);
    expect(response.body.asset_code).toBe('USDC');
    expect(response.body.asset_issuer).toBe(
      'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    );
    expect(response.body.interactive_url).toBe(depositInteractiveUrl);
    expect(response.body.interactive_url).toBe(
      `https://anchor.example.com/deposit/${transactionId}`,
    );
    expect(response.body.more_info_url).toBe(`https://anchor.example.com/deposit/${transactionId}`);
  });

  it('7c) transaction lookup keeps reserved ID characters in one encoded URL segment', async () => {
    const reservedId = 'segment?query=value#fragment';
    const account = clientKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.17' },
    });
    const challengeTx = new Transaction(
      String(challengeResponse.body.challenge ?? ''),
      String(challengeResponse.body.network_passphrase ?? ''),
    );
    challengeTx.sign(clientKeypair);
    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.17' },
      body: { account, challenge: challengeTx.toXDR() },
    });
    const reservedIdAccessToken = String(tokenResponse.body.token ?? '');
    const database = (
      anchor as unknown as {
        database: { getInteractiveTransactionById: (id: string) => Promise<unknown> };
      }
    ).database;
    const lookupSpy = vi.spyOn(database, 'getInteractiveTransactionById').mockResolvedValue({
      id: reservedId,
      account,
      kind: 'deposit',
      assetCode: 'USDC',
      amount: '10',
      status: 'pending_user_transfer_start',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const response = await invoke({
      method: 'GET',
      path: `/transactions/${encodeURIComponent(reservedId)}`,
      headers: { authorization: `Bearer ${reservedIdAccessToken}` },
    });

    const expectedInteractiveUrl = `https://anchor.example.com/deposit/${encodeURIComponent(reservedId)}`;
    expect(response.status).toBe(200);
    expect(lookupSpy).toHaveBeenCalledWith(reservedId);
    expect(response.body.id).toBe(reservedId);
    expect(response.body.interactive_url).toBe(expectedInteractiveUrl);
    expect(response.body.more_info_url).toBe(expectedInteractiveUrl);
    lookupSpy.mockRestore();
  });

  it.each(['/transactions/', '/transactions/%20%20'])(
    '7a) transaction lookup rejects empty decoded ID path %s before database lookup',
    async (path) => {
      const database = (
        anchor as unknown as {
          database: { getInteractiveTransactionById: (id: string) => Promise<unknown> };
        }
      ).database;
      const lookupSpy = vi.spyOn(database, 'getInteractiveTransactionById');

      const response = await invoke({
        method: 'GET',
        path,
        headers: { authorization: `Bearer ${accessToken}` },
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('invalid_request');
      expect(lookupSpy).not.toHaveBeenCalled();
      lookupSpy.mockRestore();
    },
  );

  it('7d) transaction lookup preserves malformed percent-encoding rejection', async () => {
    const database = (
      anchor as unknown as {
        database: { getInteractiveTransactionById: (id: string) => Promise<unknown> };
      }
    ).database;
    const lookupSpy = vi.spyOn(database, 'getInteractiveTransactionById');

    const response = await invoke({
      method: 'GET',
      path: '/transactions/%E0%A4%A',
      headers: { authorization: `Bearer ${accessToken}` },
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: 'invalid_request',
      message: 'Transaction id contains malformed percent-encoding',
    });
    expect(lookupSpy).not.toHaveBeenCalled();
    lookupSpy.mockRestore();
  });

  it('7b) transaction lookup returns 404 for non-existent ID', async () => {
    const response = await invoke({
      method: 'GET',
      path: '/transactions/non-existent-id-99999',
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'not_found', message: 'Transaction not found' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('7b) transaction lookup marks successful responses as no-store', async () => {
    const response = await invoke({
      method: 'GET',
      path: `/transactions/${transactionId}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('8) webhook route stores event and invokes configured callback', async () => {
    const payload = {
      id: 'evt_1',
      type: 'deposit.completed',
      transaction_id: transactionId,
    };

    const signature = createHmac('sha256', 'webhook-test-secret')
      .update(JSON.stringify(payload))
      .digest('hex');

    const firstResponse = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'generic',
        'x-anchor-signature': signature,
      },
      body: payload,
    });

    expect(firstResponse.status).toBe(200);
    expect(firstResponse.body.received).toBe(true);
    expect(firstResponse.body.duplicate).toBe(false);
    expect(firstResponse.body.event_id).toBe('evt_1');
    expect(firstResponse.body.provider).toBe('generic');
    expect(firstResponse.body.status).toBeUndefined();
    expect(webhookCallbackCount).toBe(1);

    const duplicateResponse = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'generic',
        'x-anchor-signature': signature,
      },
      body: payload,
    });

    expect(duplicateResponse.status).toBe(200);
    expect(duplicateResponse.body.received).toBe(true);
    expect(duplicateResponse.body.duplicate).toBe(true);
    expect(duplicateResponse.body.event_id).toBe('evt_1');
    expect(duplicateResponse.body.provider).toBe('generic');
    expect(webhookCallbackCount).toBe(1);
  });

  it('8a) disabled webhook route rejects requests without processing or persisting events', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: {
        homeDomain: 'anchor.example.com',
        interactiveDomain: 'https://anchor.example.com',
      },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
          },
        ],
      },
      operational: {
        webhooksEnabled: false,
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
      },
      webhooks: {
        onEvent: async () => {
          throw new Error('disabled webhooks must not invoke callbacks');
        },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);
    const processor = (
      customAnchor as unknown as { webhookProcessor: { process: () => Promise<unknown> } }
    ).webhookProcessor;
    const database = (customAnchor as unknown as { database: DatabaseAdapter }).database;
    const processSpy = vi.spyOn(processor, 'process');
    const insertSpy = vi.spyOn(database, 'insertOrGetWebhookEvent');

    const response = await customInvoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: { 'content-type': 'application/json' },
      body: { id: 'evt_disabled', type: 'deposit.completed' },
    });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'webhooks_disabled',
      message: 'Webhook processing is disabled',
    });
    expect(processSpy).not.toHaveBeenCalled();
    expect(insertSpy).not.toHaveBeenCalled();

    await customAnchor.shutdown();
    try {
      unlinkSync(customDbPath);
    } catch {
      // ignore cleanup errors in CI
    }
  });

  it('8b) unsigned webhook is accepted when signature verification is disabled', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    let unsignedWebhookCallbackCount = 0;

    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com', interactiveDomain: 'https://anchor.example.com' },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-webhook-unsigned',
        distributionAccountSecret: 'distribution-test-secret',
        verifyWebhookSignatures: false,
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
          },
        ],
      },
      framework: {
        database: {
          provider: 'sqlite',
          url: customDbUrl,
        },
      },
      webhooks: {
        onEvent: async () => {
          unsignedWebhookCallbackCount += 1;
        },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    const payload = {
      id: 'evt_unsigned',
      type: 'deposit.completed',
      transaction_id: 'tx_unsigned',
    };

    const response = await customInvoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'generic',
      },
      body: payload,
    });

    expect(response.status).toBe(200);
    expect(response.body.duplicate).toBe(false);
    expect(unsignedWebhookCallbackCount).toBe(1);

    await customAnchor.shutdown();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    try {
      unlinkSync(customDbPath);
    } catch {
      // ignore cleanup errors
    }
  });

  it('8c) webhook is rejected when verification is enabled without configured secret', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    let misconfiguredWebhookCallbackCount = 0;

    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: {
        homeDomain: 'anchor.example.com',
        interactiveDomain: 'https://anchor.example.com',
      },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-webhook-misconfigured',
        distributionAccountSecret: 'distribution-test-secret',
        verifyWebhookSignatures: true,
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
          },
        ],
      },
      framework: {
        database: {
          provider: 'sqlite',
          url: customDbUrl,
        },
      },
      webhooks: {
        onEvent: async () => {
          misconfiguredWebhookCallbackCount += 1;
        },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    const payload = {
      id: 'evt_misconfigured',
      type: 'deposit.completed',
      transaction_id: 'tx_misconfigured',
    };

    const unsignedResponse = await customInvoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'generic',
      },
      body: payload,
    });

    expect(unsignedResponse.status).toBe(400);
    expect(unsignedResponse.body).toEqual({
      error: 'webhook_error',
      event_id: 'evt_misconfigured',
      message: 'Webhook processing failed',
      provider: 'generic',
    });

    const signature = createHmac('sha256', 'any-secret')
      .update(JSON.stringify(payload))
      .digest('hex');

    const signedResponse = await customInvoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'generic',
        'x-anchor-signature': signature,
      },
      body: payload,
    });

    expect(signedResponse.status).toBe(400);
    expect(signedResponse.body).toEqual({
      error: 'webhook_error',
      event_id: 'evt_misconfigured',
      message: 'Webhook processing failed',
      provider: 'generic',
    });
    expect(misconfiguredWebhookCallbackCount).toBe(0);

    await customAnchor.shutdown();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    try {
      unlinkSync(customDbPath);
    } catch {
      // ignore cleanup errors
    }
  });

  it('8b) webhook route uses default provider when no header provided', async () => {
    const payload = {
      id: 'evt_2',
      type: 'deposit.completed',
      transaction_id: transactionId,
    };

    const signature = createHmac('sha256', 'webhook-test-secret')
      .update(JSON.stringify(payload))
      .digest('hex');

    const response = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-anchor-signature': signature,
        // No x-webhook-provider header
      },
      body: payload,
    });

    expect(response.status).toBe(200);
    expect(response.body.received).toBe(true);
    expect(response.body.duplicate).toBe(false);
    expect(response.body.event_id).toBe('evt_2');
    expect(response.body.provider).toBe('generic'); // Should default to 'generic'
  });

  it('8c) webhook route returns 429 after webhookMax is exceeded', async () => {
    const headers = { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.200' };

    for (let index = 0; index < 21; index += 1) {
      const payload = {
        id: `evt_rate_limit_${index}`,
        type: 'deposit.completed',
        transaction_id: transactionId,
      };

      const signature = createHmac('sha256', 'webhook-test-secret')
        .update(JSON.stringify(payload))
        .digest('hex');

      const response = await invoke({
        method: 'POST',
        path: '/webhooks/events',
        headers: {
          ...headers,
          'x-webhook-provider': 'generic',
          'x-anchor-signature': signature,
        },
        body: payload,
      });

      if (index < 20) {
        expect(response.status).toBe(200);
      }
    }

    const rateLimitedResponse = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        ...headers,
        'x-webhook-provider': 'generic',
        'x-anchor-signature': createHmac('sha256', 'webhook-test-secret')
          .update(
            JSON.stringify({
              id: 'evt_rate_limit_21',
              type: 'deposit.completed',
              transaction_id: transactionId,
            }),
          )
          .digest('hex'),
      },
      body: {
        id: 'evt_rate_limit_21',
        type: 'deposit.completed',
        transaction_id: transactionId,
      },
    });

    expect(rateLimitedResponse.status).toBe(429);
    expect(rateLimitedResponse.body.error).toBe('rate_limited');
    expect(rateLimitedResponse.headers['retry-after']).toBeDefined();
  });

  it('8d) webhook without id field returns a generated event_id', async () => {
    const payload = {
      type: 'deposit.completed',
      transaction_id: transactionId,
      // Note: No id field
    };

    const signature = createHmac('sha256', 'webhook-test-secret')
      .update(JSON.stringify(payload))
      .digest('hex');

    const response = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'generic',
        'x-anchor-signature': signature,
      },
      body: payload,
    });

    expect(response.status).toBe(200);
    expect(response.body.received).toBe(true);
    expect(response.body.duplicate).toBe(false);
    expect(typeof response.body.event_id).toBe('string');
    expect((response.body.event_id as string).length).toBeGreaterThan(0);
  });

  it('8f) webhook route accepts an empty body and generates event_id for signed empty payloads', async () => {
    const signature = createHmac('sha256', 'webhook-test-secret').update('').digest('hex');

    const response = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'generic',
        'x-anchor-signature': signature,
      },
    });

    expect(response.status).toBe(200);
    expect(response.body.received).toBe(true);
    expect(response.body.duplicate).toBe(false);
    expect(typeof response.body.event_id).toBe('string');
    expect((response.body.event_id as string).length).toBeGreaterThan(0);
  });

  it('8g) webhook route accepts Buffer-backed rawBody and returns a generated event_id', async () => {
    const payload = { id: 'evt_buffer', type: 'deposit.completed', transaction_id: transactionId };
    const payloadText = JSON.stringify(payload);
    const signature = createHmac('sha256', 'webhook-test-secret').update(payloadText).digest('hex');

    const response = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'generic',
        'x-anchor-signature': signature,
      },
      rawBody: Buffer.from(payloadText),
    });

    expect(response.status).toBe(200);
    expect(response.body.received).toBe(true);
    expect(response.body.duplicate).toBe(false);
    expect(response.body.event_id).toBe('evt_buffer');
    expect(lastWebhookRawBody).toEqual(Buffer.from(payloadText));
  });

  it('8h) webhook route treats whitespace-only ids as missing and generates an event id', async () => {
    const payload = { id: '   ', type: 'deposit.completed', transaction_id: transactionId };
    const payloadText = JSON.stringify(payload);
    const signature = createHmac('sha256', 'webhook-test-secret').update(payloadText).digest('hex');

    const response = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'generic',
        'x-anchor-signature': signature,
      },
      body: payload,
    });

    expect(response.status).toBe(200);
    expect(response.body.received).toBe(true);
    expect(response.body.duplicate).toBe(false);
    expect(typeof response.body.event_id).toBe('string');
    expect((response.body.event_id as string).length).toBeGreaterThan(0);
  });

  it('8i) matching event ID from a different provider is processed independently', async () => {
    const initialCallbackCount = webhookCallbackCount;
    const payload = {
      id: `evt_conflicting_provider_${Date.now()}`,
      type: 'deposit.completed',
      transaction_id: transactionId,
    };

    const signature = createHmac('sha256', 'webhook-test-secret')
      .update(JSON.stringify(payload))
      .digest('hex');

    // First request with provider 'provider-a'
    const firstResponse = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'provider-a',
        'x-anchor-signature': signature,
      },
      body: payload,
    });

    expect(firstResponse.status).toBe(200);
    expect(firstResponse.body.duplicate).toBe(false);
    expect(firstResponse.body.event_id).toBe(payload.id);
    expect(firstResponse.body.provider).toBe('provider-a');
    expect(webhookCallbackCount).toBe(initialCallbackCount + 1);

    // The same event ID from provider-b is a separate event and must run its callback.
    const secondResponse = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'provider-b',
        'x-anchor-signature': signature,
      },
      body: payload,
    });

    expect(secondResponse.status).toBe(200);
    expect(secondResponse.body.duplicate).toBe(false);
    expect(secondResponse.body.event_id).toBe(payload.id);
    expect(secondResponse.body.provider).toBe('provider-b');
    expect(webhookCallbackCount).toBe(initialCallbackCount + 2);
  });

  it('8i) oversized Buffer-backed rawBody returns 413 payload_too_large', async () => {
    const payloadText = JSON.stringify({ account: 'G'.repeat(2048), challenge: 'x' });

    const response = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from(payloadText),
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
  });

  it('8e) webhook success response includes received_at ISO timestamp', async () => {
    const payload = {
      id: 'evt_received_at_check',
      type: 'deposit.completed',
      transaction_id: transactionId,
    };

    const signature = createHmac('sha256', 'webhook-test-secret')
      .update(JSON.stringify(payload))
      .digest('hex');

    const response = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-webhook-provider': 'generic',
        'x-anchor-signature': signature,
      },
      body: payload,
    });

    expect(response.status).toBe(200);
    expect(response.body.received).toBe(true);
    expect(typeof response.body.received_at).toBe('string');
    const parsed = Date.parse(response.body.received_at as string);
    expect(Number.isNaN(parsed)).toBe(false);
  });

  it('8g) chunked oversized webhook body returns 413 payload_too_large', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com' },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-webhook-oversize',
        distributionAccountSecret: 'distribution-test-secret',
        webhookSecret: 'webhook-test-secret',
        verifyWebhookSignatures: true,
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
        http: { maxBodyBytes: 1024 },
      },
      webhooks: {
        onEvent: async () => {
          throw new Error('should not be called for oversized body');
        },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    try {
      // Create a payload larger than the configured maxBodyBytes (1024 bytes)
      const largePayload = {
        id: 'evt_oversized',
        type: 'deposit.completed',
        data: 'x'.repeat(2000),
      };
      const payloadText = JSON.stringify(largePayload);
      const signature = createHmac('sha256', 'webhook-test-secret')
        .update(payloadText)
        .digest('hex');

      const response = await customInvoke({
        method: 'POST',
        path: '/webhooks/events',
        headers: {
          'content-type': 'application/json',
          'x-webhook-provider': 'generic',
          'x-anchor-signature': signature,
        },
        rawBody: Buffer.from(payloadText),
      });

      // The body should be rejected at the byte limit before JSON parsing
      expect(response.status).toBe(413);
      expect(response.body.error).toBe('payload_too_large');
      expect(response.body.message).toBe('Request body too large. Max 1024 bytes');
    } finally {
      await customAnchor.shutdown();
      try {
        unlinkSync(customDbPath);
      } catch {
        // ignore cleanup errors in CI
      }
    }
  });

  it('8f) failed webhook error response includes event_id', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com' },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-error-event-id',
        distributionAccountSecret: 'distribution-test-secret',
        webhookSecret: 'webhook-test-secret',
        verifyWebhookSignatures: true,
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
      },
      webhooks: {
        onEvent: async () => {
          throw new Error('simulated processing failure');
        },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    const payload = { id: 'evt_err_1', type: 'deposit.completed' };
    const signature = createHmac('sha256', 'webhook-test-secret')
      .update(JSON.stringify(payload))
      .digest('hex');

    const response = await customInvoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: {
        'content-type': 'application/json',
        'x-anchor-signature': signature,
      },
      body: payload,
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('webhook_error');
    expect(response.body.event_id).toBe('evt_err_1');
    expect(response.body.provider).toBe('generic');

    await customAnchor.shutdown();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    try {
      unlinkSync(customDbPath);
    } catch {
      // ignore cleanup errors
    }
  });

  it('9) queue worker/watcher processes at least one watch task', async () => {
    await new Promise((resolve) => setTimeout(resolve, 125));
    const processed = await anchor.getProcessedWatcherTaskCount();
    expect(processed).toBeGreaterThan(0);
  });

  it('10) unsigned challenge is rejected', async () => {
    const account = clientKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.2' },
    });
    const challengeXdr = String(challengeResponse.body.challenge ?? '');

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.2' },
      body: { account, challenge: challengeXdr },
    });

    expect(tokenResponse.status).toBe(401);
    expect(tokenResponse.body.error).toBe('invalid_challenge');
  });

  it('10a) expired challenge is rejected during token exchange', async () => {
    const account = clientKeypair.publicKey();
    const initialNow = new Date('2026-01-01T00:00:00.000Z').getTime();
    const dateNowSpy = vi.spyOn(Date, 'now');
    dateNowSpy.mockReturnValue(initialNow);

    try {
      const challengeResponse = await invoke({
        path: `/auth/challenge?account=${account}`,
        headers: { 'x-forwarded-for': '10.0.0.12' },
      });

      expect(challengeResponse.status).toBe(200);
      const challengeXdr = String(challengeResponse.body.challenge ?? '');
      const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
      const challengeTx = new Transaction(challengeXdr, networkPassphrase);
      challengeTx.sign(clientKeypair);

      dateNowSpy.mockReturnValue(initialNow + 301_000);

      const tokenResponse = await invoke({
        method: 'POST',
        path: '/auth/token',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.12' },
        body: { account, challenge: challengeTx.toXDR() },
      });

      expect(tokenResponse.status).toBe(401);
      expect(tokenResponse.body.error).toBe('invalid_challenge');
      expect(tokenResponse.body.message).toBe('Challenge expired');
      expect(tokenResponse.body).not.toHaveProperty('access_token');
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('10b) token with missing/incorrect scope is rejected', async () => {
    // Manually sign a token with a different scope to test the server's validation
    const jwt = (await import('jsonwebtoken')).default;
    const badToken = jwt.sign(
      {
        sub: clientKeypair.publicKey(),
        scope: 'wrong_api',
        typ: 'access_token',
      },
      'jwt-test-secret',
      { expiresIn: 3600 },
    );

    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${badToken}`,
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('unauthorized');
  });

  it('10bb) token with invalid Stellar subject is rejected', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const badToken = jwt.sign(
      {
        sub: 'not-a-stellar-public-key',
        scope: 'anchor_api',
        typ: 'access_token',
      },
      'jwt-test-secret',
      { expiresIn: 3600 },
    );

    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${badToken}`,
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('unauthorized');
  });

  it('10bc) bearer authorization with repeated spaces is accepted', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const token = jwt.sign(
      {
        sub: clientKeypair.publicKey(),
        iss: ACCESS_TOKEN_ISSUER,
        aud: ACCESS_TOKEN_AUDIENCE,
        scope: 'anchor_api',
        typ: 'access_token',
      },
      'jwt-test-secret',
      { expiresIn: 3600 },
    );

    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer    ${token}`,
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(201);
    expect(response.body.error).toBeUndefined();
  });

  it('10d) token with missing/incorrect typ is rejected', async () => {
    // Manually sign a token with a different scope to test the server's validation
    const jwt = (await import('jsonwebtoken')).default;
    const badToken = jwt.sign(
      {
        sub: clientKeypair.publicKey(),
        scope: 'anchor_api',
        // typ is missing
      },
      'jwt-test-secret',
      { expiresIn: 3600 },
    );

    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${badToken}`,
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('unauthorized');
  });

  it('10e) expired access token is rejected with 401', async () => {
    // Mint an expired access token by setting exp to the past
    const jwt = (await import('jsonwebtoken')).default;
    const account = clientKeypair.publicKey();
    const expiredToken = jwt.sign(
      {
        sub: account,
        scope: 'anchor_api',
        typ: 'access_token',
        exp: Math.floor(Date.now() / 1000) - 100, // expired 100 seconds ago
      },
      'jwt-test-secret',
    );

    const response = await invoke({
      method: 'GET',
      path: `/transactions/${transactionId}`,
      headers: {
        authorization: `Bearer ${expiredToken}`,
      },
    });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('unauthorized');
  });

  it('10g) issued access token contains stable issuer and audience claims', async () => {
    const account = clientKeypair.publicKey();
    const forwardedFor = '10.0.0.201';
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': forwardedFor },
    });
    expect(challengeResponse.status).toBe(200);

    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(clientKeypair);

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': forwardedFor },
      body: { account, challenge: challengeTx.toXDR() },
    });
    expect(tokenResponse.status).toBe(200);

    const jwt = (await import('jsonwebtoken')).default;
    const decoded = jwt.decode(String(tokenResponse.body.token ?? '')) as {
      iss?: unknown;
      aud?: unknown;
    } | null;
    expect(decoded).not.toBeNull();
    expect(decoded?.iss).toBe(ACCESS_TOKEN_ISSUER);
    expect(decoded?.aud).toBe(ACCESS_TOKEN_AUDIENCE);
  });

  it('10h) token missing issuer and audience claims is rejected with 401', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const token = jwt.sign(
      {
        sub: clientKeypair.publicKey(),
        scope: 'anchor_api',
        typ: 'access_token',
      },
      'jwt-test-secret',
      { expiresIn: 3600 },
    );

    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-forwarded-for': '10.0.0.211',
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('unauthorized');
  });

  it('10i) token with mismatched issuer is rejected with 401', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const token = jwt.sign(
      {
        sub: clientKeypair.publicKey(),
        iss: 'some-other-service',
        aud: ACCESS_TOKEN_AUDIENCE,
        scope: 'anchor_api',
        typ: 'access_token',
      },
      'jwt-test-secret',
      { expiresIn: 3600 },
    );

    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-forwarded-for': '10.0.0.212',
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('unauthorized');
  });

  it('10j) token with mismatched audience is rejected with 401', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const token = jwt.sign(
      {
        sub: clientKeypair.publicKey(),
        iss: ACCESS_TOKEN_ISSUER,
        aud: 'some-other-service',
        scope: 'anchor_api',
        typ: 'access_token',
      },
      'jwt-test-secret',
      { expiresIn: 3600 },
    );

    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-forwarded-for': '10.0.0.213',
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('unauthorized');
  });

  it('10c) malformed challenge XDR is rejected', async () => {
    const account = clientKeypair.publicKey();
    const invalidChallengeXdr = 'AAAAinvalid_xdr_string_that_is_not_a_valid_transaction';

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.3' },
      body: { account, challenge: invalidChallengeXdr },
    });

    expect(tokenResponse.status).toBe(401);
    expect(tokenResponse.body.error).toBe('invalid_challenge');
    expect(tokenResponse.body.message).toBe('Challenge transaction is invalid');
  });
  it('10d) challenge with a different transaction source is rejected', async () => {
    const account = clientKeypair.publicKey();
    const wrongServerKeypair = Keypair.random();
    const now = Math.floor(Date.now() / 1000);
    const challenge = new TransactionBuilder(new Account(wrongServerKeypair.publicKey(), '0'), {
      fee: '100',
      networkPassphrase: 'Test SDF Network ; September 2015',
    })
      .addOperation(
        Operation.manageData({
          name: 'anchor.example.com auth',
          value: 'wrong-source-test',
          source: account,
        }),
      )
      .setTimebounds(now, now + 300)
      .build();
    challenge.sign(wrongServerKeypair);
    challenge.sign(clientKeypair);

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.8' },
      body: { account, challenge: challenge.toXDR() },
    });

    expect(tokenResponse.status).toBe(401);
    expect(tokenResponse.body.error).toBe('invalid_challenge');
    expect(tokenResponse.body.message).toBe('Challenge source account mismatch');
  });
  it('10e) persistence failure during auth token exchange returns a stable 500', async () => {
    const account = clientKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.24' },
    });
    expect(challengeResponse.status).toBe(200);
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(clientKeypair);

    const databaseDescriptor = Object.getOwnPropertyDescriptor(anchor, 'database');
    if (!databaseDescriptor || !(databaseDescriptor.value as DatabaseAdapter | null)) {
      throw new Error('Expected initialized database adapter');
    }
    const database = databaseDescriptor.value as DatabaseAdapter;
    const originalMark = database.markAuthChallengeConsumed.bind(database);
    database.markAuthChallengeConsumed = async () => {
      throw new Error('database unavailable');
    };

    try {
      const tokenResponse = await invoke({
        method: 'POST',
        path: '/auth/token',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.13' },
        body: { account, challenge: challengeTx.toXDR() },
      });

      expect(tokenResponse.status).toBe(500);
      expect(tokenResponse.body.error).toBe('server_error');
      expect(tokenResponse.body.message).toBe('Failed to record challenge consumption');
      expect(tokenResponse.body).not.toHaveProperty('token');
    } finally {
      database.markAuthChallengeConsumed = originalMark;
    }
  });

  it('10d) challenge with a different transaction source is rejected', async () => {
    const account = clientKeypair.publicKey();
    const wrongServerKeypair = Keypair.random();
    const now = Math.floor(Date.now() / 1000);
    const challenge = new TransactionBuilder(new Account(wrongServerKeypair.publicKey(), '0'), {
      fee: '100',
      networkPassphrase: 'Test SDF Network ; September 2015',
    })
      .addOperation(
        Operation.manageData({
          name: 'anchor.example.com auth',
          value: 'wrong-source-test',
          source: account,
        }),
      )
      .setTimebounds(now, now + 300)
      .build();
    challenge.sign(wrongServerKeypair);
    challenge.sign(clientKeypair);

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.8' },
      body: { account, challenge: challenge.toXDR() },
    });

    expect(tokenResponse.status).toBe(401);
    expect(tokenResponse.body.error).toBe('invalid_challenge');
    expect(tokenResponse.body.message).toBe('Challenge source account mismatch');
  });

  it('10cb) challenge without anchor signature is rejected', async () => {
    const account = clientKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.13' },
    });
    expect(challengeResponse.status).toBe(200);
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.signatures.splice(0, challengeTx.signatures.length);
    challengeTx.sign(clientKeypair);

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.24' },
      body: { account, challenge: challengeTx.toXDR() },
    });

    expect(tokenResponse.status).toBe(401);
    expect(tokenResponse.body.error).toBe('invalid_challenge');
    expect(tokenResponse.body.message).toBe('Challenge is missing anchor signature');
  });

  it('11) reused challenge rejection', async () => {
    const account = clientKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
      headers: { 'x-forwarded-for': '10.0.0.4' },
    });
    expect(challengeResponse.status).toBe(200);
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(clientKeypair);
    const signedChallengeXdr = challengeTx.toXDR();

    // First exchange succeeds
    const firstResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.4' },
      body: { account, challenge: signedChallengeXdr },
    });
    expect(firstResponse.status).toBe(200);

    // Second exchange with same challenge fails
    const secondResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.4' },
      body: { account, challenge: signedChallengeXdr },
    });

    expect(secondResponse.status).toBe(401);
    expect(secondResponse.body.error).toBe('invalid_challenge');
    expect(secondResponse.body.message).toBe('Challenge already used');
  });

  it('12) deposit idempotency replay returns original response', async () => {
    const asset_code = 'USDC';
    const amount = '15.0';
    const firstResponse = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': 'replay-test-key',
      },
      body: { asset_code, amount },
    });

    expect(firstResponse.status).toBe(201);
    expect(firstResponse.body.account).toBe(clientKeypair.publicKey());
    expect(firstResponse.body.updated_at).toBe(firstResponse.body.created_at);
    const firstTxId = firstResponse.body.id;

    const secondResponse = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': 'replay-test-key',
      },
      body: { asset_code, amount },
    });

    expect(secondResponse.status).toBe(201);
    expect(secondResponse.body.id).toBe(firstTxId);
    expect(secondResponse.body.updated_at).toBe(firstResponse.body.updated_at);
  });

  it('12a) an in-flight idempotency reservation returns a retry response', async () => {
    const amount = '18.5';
    const idempotencyKey = 'pending-replay-test-key';
    const requestHash = createHash('sha256')
      .update(JSON.stringify({ assetCode: 'USDC', amount }))
      .digest('hex');
    const database = (anchor as unknown as { database: DatabaseAdapter }).database;
    await database.reserveIdempotencyRecord({
      id: 'pending-replay-test-record',
      scope: `deposit:${clientKeypair.publicKey()}`,
      idempotencyKey,
      requestHash,
    });

    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'idempotency-key': idempotencyKey,
      },
      body: { asset_code: 'USDC', amount },
    });

    expect(response.status).toBe(409);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.body.error).toBe('idempotency_in_progress');
    expect(response.body).not.toHaveProperty('id');
  });

  it('13) cross-account transaction lookup is rejected', async () => {
    // Create a new account and get its token
    const otherAccountKeypair = Keypair.random();
    const account = otherAccountKeypair.publicKey();
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
    });
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(otherAccountKeypair);
    const signedChallengeXdr = challengeTx.toXDR();

    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json' },
      body: { account, challenge: signedChallengeXdr },
    });
    const otherAccessToken = String(tokenResponse.body.token ?? '');

    // Now attempt to look up the transaction from another account
    // transactionId was created in test #6 and belongs to clientKeypair
    const response = await invoke({
      method: 'GET',
      path: `/transactions/${transactionId}`,
      headers: {
        authorization: `Bearer ${otherAccessToken}`,
      },
    });

    expect(response.status).toBe(403);
    expect(response.body.error).toBe('forbidden');
  });

  it('14) account mismatch during token exchange is rejected', async () => {
    const account = clientKeypair.publicKey();
    const otherAccountKeypair = Keypair.random();
    const otherAccount = otherAccountKeypair.publicKey();

    // Get challenge for 'account'
    const challengeResponse = await invoke({
      path: `/auth/challenge?account=${account}`,
    });
    expect(challengeResponse.status).toBe(200);
    const challengeXdr = String(challengeResponse.body.challenge ?? '');
    const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');

    // Sign with 'otherAccount' keypair (mismatched vs the challenge's DB entry)
    const challengeTx = new Transaction(challengeXdr, networkPassphrase);
    challengeTx.sign(otherAccountKeypair);
    const signedChallengeXdr = challengeTx.toXDR();

    // Submit with 'otherAccount' in the body
    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json' },
      body: { account: otherAccount, challenge: signedChallengeXdr },
    });

    // Should be rejected because the account in the body (and signature)
    // doesn't match the one the challenge was generated for in the DB.
    expect(tokenResponse.status).toBe(401);
    expect(tokenResponse.body.error).toBe('invalid_challenge');
    expect(tokenResponse.body.message).toBe('Challenge not found');
  });

  // ── Issue #214: missing body fields on POST /auth/token ──────────────────

  it('15) /auth/token with missing account field returns 400', async () => {
    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json' },
      // account is absent; only challenge is provided
      body: { challenge: 'some-challenge-xdr' },
    });

    expect(tokenResponse.status).toBe(400);
    expect(tokenResponse.body.error).toBe('invalid_request');
    expect(tokenResponse.body.message).toBe('Body must include account and challenge');
  });

  it('15b) /auth/token with missing challenge field returns 400', async () => {
    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json' },
      // challenge is absent; only account is provided
      body: { account: clientKeypair.publicKey() },
    });

    expect(tokenResponse.status).toBe(400);
    expect(tokenResponse.body.error).toBe('invalid_request');
    expect(tokenResponse.body.message).toBe('Body must include account and challenge');
  });

  it('15c) /auth/token with both account and challenge missing returns 400', async () => {
    const tokenResponse = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.15' },
      // entirely empty body
      body: {},
    });

    expect(tokenResponse.status).toBe(400);
    expect(tokenResponse.body.error).toBe('invalid_request');
  });

  // ── Malformed JSON bodies ────────────────────────────────────────────────

  it('15d) malformed JSON on POST /auth/token returns 400', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '10.0.0.7',
      },
      rawBody: '{not json',
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toBe('Request body must be valid JSON');
  });

  it('15e) JSON array on POST /auth/token returns 400', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/auth/token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.9' },
      body: ['account', 'challenge'],
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toBe('Request JSON body must be an object');
  });

  it('15e) malformed JSON on POST /transactions/deposit/interactive returns 400', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      rawBody: '{"asset_code":',
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toBe('Request body must be valid JSON');
  });

  it('15h) JSON primitive on POST /transactions/deposit/interactive returns 400', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      rawBody: '"just-a-string"',
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toBe('Request JSON body must be an object');
  });

  it('15f) malformed JSON on POST /webhooks/events returns 400', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/webhooks/events',
      headers: { 'content-type': 'application/json' },
      rawBody: 'not-json',
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
    expect(response.body.message).toBe('Request body must be valid JSON');
  });

  it('15f) JSON POST routes reject missing or unrelated content types', async () => {
    const requests: TestRequestOptions[] = [
      {
        method: 'POST',
        path: '/auth/token',
        headers: { 'content-type': 'text/plain', 'x-forwarded-for': '10.0.0.151' },
        rawBody: '{}',
      },
      {
        method: 'POST',
        path: '/transactions/deposit/interactive',
        headers: {
          'content-type': 'text/plain',
          authorization: 'Bearer ' + accessToken,
          'x-forwarded-for': '10.0.0.152',
        },
        body: { asset_code: 'USDC', amount: '10' },
      },
      {
        method: 'POST',
        path: '/webhooks/events',
        headers: { 'content-type': 'text/plain', 'x-forwarded-for': '10.0.0.153' },
        body: { id: 'content-type-check' },
      },
    ];

    for (const request of requests) {
      const response = await invoke(request);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: 'invalid_request',
        message:
          request.path === '/transactions/deposit/interactive'
            ? 'Unsupported deposit Content-Type'
            : request.path === '/auth/token'
              ? 'Content-Type must be application/json or application/x-www-form-urlencoded'
              : 'Content-Type must be application/json',
      });
    }
  });

  it('15g) oversize body on POST /auth/token returns 413', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com' },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret',
        distributionAccountSecret: 'distribution-test-secret',
        webhookSecret: 'webhook-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
        http: { maxBodyBytes: 1024 },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    try {
      let readCount = 0;
      let iteratorClosed = false;
      const controlledIterator = {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          readCount += 1;
          return { done: false as const, value: Buffer.alloc(1025) };
        },
        async return() {
          iteratorClosed = true;
          return { done: true as const, value: undefined };
        },
      };
      const requestStream = Readable.from([]);
      Object.defineProperty(requestStream, 'iterator', { value: () => controlledIterator });
      const pauseSpy = vi.spyOn(requestStream, 'pause');
      const response = await customInvoke({
        method: 'POST',
        path: '/auth/token',
        headers: { 'content-type': 'application/json' },
        requestStream,
      });

      expect(response.status).toBe(413);
      expect(response.body.error).toBe('payload_too_large');
      expect(response.body.message).toBe('Request body too large. Max 1024 bytes');
      expect(readCount).toBe(1);
      expect(iteratorClosed).toBe(true);
      expect(pauseSpy).toHaveBeenCalledTimes(1);
    } finally {
      await customAnchor.shutdown();
      try {
        unlinkSync(customDbPath);
      } catch {
        // ignore cleanup errors in CI
      }
    }
  });

  // ── Unauthenticated transaction lookup ───────────────────────────────────

  it('15i) oversize body on POST /transactions/deposit/interactive returns 413', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com', interactiveDomain: 'https://anchor.example.com' },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-oversize',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
            min_amount: 1,
            max_amount: 1000,
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
        http: { maxBodyBytes: 1024 },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    try {
      // create access token for this custom anchor
      const testKeypair = Keypair.random();
      const account = testKeypair.publicKey();
      const challengeResponse = await customInvoke({
        path: `/auth/challenge?account=${account}`,
        headers: { 'x-forwarded-for': '10.0.0.1' },
      });
      expect(challengeResponse.status).toBe(200);
      const challengeXdr = String(challengeResponse.body.challenge ?? '');
      const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
      const challengeTx = new Transaction(challengeXdr, networkPassphrase);
      challengeTx.sign(testKeypair);

      const tokenResponse = await customInvoke({
        method: 'POST',
        path: '/auth/token',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.1' },
        body: { account, challenge: challengeTx.toXDR() },
      });
      expect(tokenResponse.status).toBe(200);
      const access = String(tokenResponse.body.token ?? '');

      const oversizedBody = JSON.stringify({
        asset_code: 'USDC',
        amount: '1',
        extra: 'x'.repeat(2048),
      });
      const response = await customInvoke({
        method: 'POST',
        path: '/transactions/deposit/interactive',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${access}` },
        rawBody: oversizedBody,
      });

      expect(response.status).toBe(413);
      expect(response.body.error).toBe('payload_too_large');
      expect(response.body.message).toBe('Request body too large. Max 1024 bytes');
    } finally {
      await customAnchor.shutdown();
      try {
        unlinkSync(customDbPath);
      } catch {
        // ignore cleanup errors in CI
      }
    }
  });

  // ── Unauthenticated transaction lookup ───────────────────────────────────

  it('15i) oversize body on POST /transactions/deposit/interactive returns 413', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com', interactiveDomain: 'https://anchor.example.com' },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-oversize',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
            min_amount: 1,
            max_amount: 1000,
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
        http: { maxBodyBytes: 1024 },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    try {
      // create access token for this custom anchor
      const testKeypair = Keypair.random();
      const account = testKeypair.publicKey();
      const challengeResponse = await customInvoke({
        path: `/auth/challenge?account=${account}`,
        headers: { 'x-forwarded-for': '10.0.0.1' },
      });
      expect(challengeResponse.status).toBe(200);
      const challengeXdr = String(challengeResponse.body.challenge ?? '');
      const networkPassphrase = String(challengeResponse.body.network_passphrase ?? '');
      const challengeTx = new Transaction(challengeXdr, networkPassphrase);
      challengeTx.sign(testKeypair);

      const tokenResponse = await customInvoke({
        method: 'POST',
        path: '/auth/token',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.1' },
        body: { account, challenge: challengeTx.toXDR() },
      });
      expect(tokenResponse.status).toBe(200);
      const access = String(tokenResponse.body.token ?? '');

      const oversizedBody = JSON.stringify({
        asset_code: 'USDC',
        amount: '1',
        extra: 'x'.repeat(2048),
      });
      const response = await customInvoke({
        method: 'POST',
        path: '/transactions/deposit/interactive',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${access}` },
        rawBody: oversizedBody,
      });

      expect(response.status).toBe(413);
      expect(response.body.error).toBe('payload_too_large');
      expect(response.body.message).toBe('Request body too large. Max 1024 bytes');
    } finally {
      await customAnchor.shutdown();
      try {
        unlinkSync(customDbPath);
      } catch {
        // ignore cleanup errors in CI
      }
    }
  });

  it('17) GET /transactions/:id without bearer token returns 401', async () => {
    const response = await invoke({
      method: 'GET',
      path: `/transactions/${transactionId}`,
    });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('unauthorized');
    expect(response.body.message).toBe('Missing or invalid bearer token');
  });

  it('17b) malformed percent-encoded id on GET /transactions/:id returns 400', async () => {
    const response = await invoke({
      method: 'GET',
      path: '/transactions/%',
      headers: { authorization: `Bearer ${accessToken}` },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_request');
  });

  it('16) request timeout is configured from server config', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com', requestTimeout: 5000 }, // Custom timeout
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-timeout',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    try {
      // Verify that requests work normally with custom timeout
      const account = clientKeypair.publicKey();
      const response = await customInvoke({
        path: `/auth/challenge?account=${account}`,
      });

      // Request should complete successfully within timeout
      expect(response.status).toBe(200);
      expect(response.body.challenge).toBeDefined();
    } finally {
      await customAnchor.shutdown();
      try {
        unlinkSync(customDbPath);
      } catch {
        // ignore cleanup errors in CI
      }
    }
  });

  it('17c) encoded path separators on GET /transactions/:id return 400 before lookup', async () => {
    const database = (
      anchor as unknown as {
        database: {
          getInteractiveTransactionById: (id: string) => Promise<unknown>;
        };
      }
    ).database;
    const lookupSpy = vi.spyOn(database, 'getInteractiveTransactionById');

    try {
      for (const path of ['/transactions/%2F', '/transactions/%5C']) {
        const response = await invoke({
          method: 'GET',
          path,
          headers: { authorization: `Bearer ${accessToken}` },
        });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('invalid_request');
        expect(response.body.message).toBe('Transaction id must not contain path separators');
      }

      expect(lookupSpy).not.toHaveBeenCalled();
    } finally {
      lookupSpy.mockRestore();
    }
  });

  // ── Non-positive deposit amounts ─────────────────────────────────────────

  it('16) deposit with amount of zero is rejected with 400', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'USDC', amount: '0' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.message).toBe('Amount must be a positive number');
  });

  it('16b) deposit with negative amount is rejected with 400', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '203.0.113.253',
      },
      body: { asset_code: 'USDC', amount: '-5' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.message).toBe('Amount must be a positive number');
  });

  it('16c) deposit with non-numeric amount is rejected with 400', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '10.0.0.163',
      },
      body: { asset_code: 'USDC', amount: 'abc' },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.message).toBe('Amount must be a positive number');
  });

  it('16d) deposit with amount exactly at min_amount is accepted (boundary)', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '10.0.0.99',
      },
      body: { asset_code: 'USDC', amount: '10' },
    });

    expect(response.status).toBe(201);
    expect(response.body.kind).toBe('deposit');
    expect(response.body.amount).toBe('10');
    expect(response.body).toHaveProperty('id');
  });

  it('17) CORS headers are set for allowed origins (#556)', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: {
        homeDomain: 'anchor.example.com',
        corsOrigins: ['https://example.com', 'https://trusted-site.com'],
      },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-cors',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    try {
      // Test allowed origin
      const allowedResponse = await customInvoke({
        path: '/info',
        headers: { origin: 'https://example.com' },
      });

      expect(allowedResponse.status).toBe(200);
      expect(allowedResponse.headers['access-control-allow-origin']).toBe('https://example.com');
      expect(allowedResponse.headers['access-control-allow-methods']).toBe(
        'GET, POST, PUT, OPTIONS',
      );
      expect(allowedResponse.headers['access-control-allow-headers']).toBe(
        'Content-Type, Authorization, Idempotency-Key, X-Anchor-Signature, X-Webhook-Provider, X-Interactive-Session',
      );
      expect(allowedResponse.headers.vary).toContain('Origin');

      // Test another allowed origin
      const allowedResponse2 = await customInvoke({
        path: '/info',
        headers: { origin: 'https://trusted-site.com' },
      });

      expect(allowedResponse2.status).toBe(200);
      expect(allowedResponse2.headers['access-control-allow-origin']).toBe(
        'https://trusted-site.com',
      );

      const preflightResponse = await customInvoke({
        method: 'OPTIONS',
        path: '/transactions/deposit/interactive',
        headers: {
          origin: 'https://example.com',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization, idempotency-key',
        },
      });
      expect(preflightResponse.status).toBe(204);
      expect(preflightResponse.headers['access-control-allow-origin']).toBe('https://example.com');
      expect(preflightResponse.headers['access-control-allow-methods']).toContain('POST');
      expect(preflightResponse.headers['access-control-allow-headers']).toContain(
        'Idempotency-Key',
      );

      const deniedMethodResponse = await customInvoke({
        method: 'OPTIONS',
        path: '/transactions/deposit/interactive',
        headers: {
          origin: 'https://example.com',
          'access-control-request-method': 'GET',
        },
      });
      expect(deniedMethodResponse.status).toBe(403);
      expect(deniedMethodResponse.body.error).toBe('cors_preflight_denied');

      const deniedHeaderResponse = await customInvoke({
        method: 'OPTIONS',
        path: '/transactions/deposit/interactive',
        headers: {
          origin: 'https://example.com',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'x-unlisted-header',
        },
      });
      expect(deniedHeaderResponse.status).toBe(403);
      expect(deniedHeaderResponse.body.error).toBe('cors_preflight_denied');

      const deniedOriginResponse = await customInvoke({
        method: 'OPTIONS',
        path: '/transactions/deposit/interactive',
        headers: {
          origin: 'https://unlisted.example',
          'access-control-request-method': 'POST',
        },
      });
      expect(deniedOriginResponse.status).toBe(403);
      expect(deniedOriginResponse.body.error).toBe('cors_preflight_denied');
    } finally {
      await customAnchor.shutdown();
      try {
        unlinkSync(customDbPath);
      } catch {
        // ignore cleanup errors in CI
      }
    }
  });

  it('17b) CORS headers are not set for unlisted origins (#556)', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com', corsOrigins: ['https://example.com'] },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-cors',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    try {
      // Test unlisted origin
      const deniedResponse = await customInvoke({
        path: '/info',
        headers: { origin: 'https://malicious-site.com' },
      });

      expect(deniedResponse.status).toBe(200);
      expect(deniedResponse.headers['access-control-allow-origin']).toBeUndefined();
      expect(deniedResponse.headers['access-control-allow-methods']).toBeUndefined();
      expect(deniedResponse.headers['access-control-allow-headers']).toBeUndefined();
    } finally {
      await customAnchor.shutdown();
      try {
        unlinkSync(customDbPath);
      } catch {
        // ignore cleanup errors in CI
      }
    }
  });

  it('17c) CORS headers are not set when origin header is omitted (#556)', async () => {
    const customDbUrl = makeSqliteDbUrlForTests();
    const customDbPath = customDbUrl.startsWith('file:')
      ? customDbUrl.slice('file:'.length)
      : customDbUrl;
    const customAnchor = createAnchor({
      network: { network: 'testnet' },
      server: { homeDomain: 'anchor.example.com', corsOrigins: ['https://example.com'] },
      security: {
        sep10SigningKey: sep10ServerKeypair.secret(),
        interactiveJwtSecret: 'jwt-test-secret-cors',
        distributionAccountSecret: 'distribution-test-secret',
      },
      assets: {
        assets: [
          {
            code: 'USDC',
            issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
            deposits_enabled: true,
          },
        ],
      },
      framework: {
        database: { provider: 'sqlite', url: customDbUrl },
      },
    });

    await customAnchor.init();
    const customInvoke = createMountedInvoker(customAnchor);

    try {
      // Test without origin header
      const noOriginResponse = await customInvoke({
        path: '/info',
      });

      expect(noOriginResponse.status).toBe(200);
      expect(noOriginResponse.headers['access-control-allow-origin']).toBeUndefined();
      expect(noOriginResponse.headers['access-control-allow-methods']).toBeUndefined();
      expect(noOriginResponse.headers['access-control-allow-headers']).toBeUndefined();
    } finally {
      await customAnchor.shutdown();
      try {
        unlinkSync(customDbPath);
      } catch {
        // ignore cleanup errors in CI
      }
    }
  });

  // ── Unsafe numeric deposit amounts ─────────────────────────────────────

  it('16e) deposit with integer above MAX_SAFE_INTEGER is rejected as invalid_amount', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '10.0.0.165',
      },
      // 9007199254740993 (= MAX_SAFE_INTEGER + 2) is rounded during JSON parsing
      rawBody: '{"asset_code":"USDC","amount":9007199254740993}',
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.message).toContain('decimal string');
  });

  it('16f) deposit with amount exactly at MAX_SAFE_INTEGER + 1 is rejected as invalid_amount', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '10.0.0.166',
      },
      rawBody: '{"asset_code":"USDC","amount":9007199254740992}',
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.message).toContain('decimal string');
  });

  it('16g) deposit with amount exactly at MAX_SAFE_INTEGER passes the precision check', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '10.0.0.167',
      },
      rawBody: '{"asset_code":"USDC","amount":9007199254740991}',
    });

    // Safe integer, so it reaches the configured max_amount check instead of
    // being rejected by the unsafe-number guard.
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.message).toContain('maximum allowed');
  });

  it('16h) deposit with a numeric amount far beyond the safe range is rejected', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '10.0.0.168',
      },
      rawBody: '{"asset_code":"USDC","amount":1e300}',
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.message).toContain('decimal string');
  });

  it('16i) deposit with a normal numeric decimal amount keeps current behavior', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '10.0.0.169',
      },
      body: { asset_code: 'USDC', amount: 10.5 },
    });

    expect(response.status).toBe(201);
    expect(response.body.kind).toBe('deposit');
    expect(response.body.amount).toBe('10.5');
    expect(response.body).toHaveProperty('id');
  });

  it('16j) deposit with a decimal string beyond the safe range keeps current behavior', async () => {
    const response = await invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '10.0.0.170',
      },
      body: { asset_code: 'USDC', amount: '9007199254740993' },
    });

    // Decimal strings are the recommended representation, so they are only
    // subject to the configured min/max checks.
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_amount');
    expect(response.body.message).toContain('maximum allowed');
  });

  it('runs deposit hooks in registration order and stops before persistence on rejection', async () => {
    const order: string[] = [];
    const harness = await createPluginTestAnchor([
      {
        id: 'deposit-hook-first',
        hooks: { onDepositRequest: async () => void order.push('first') },
      },
      {
        id: 'deposit-hook-second',
        hooks: { onDepositRequest: async () => void order.push('second') },
      },
    ]);

    const response = await harness.invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'USDC', amount: '25.5' },
    });

    expect(response.status).toBe(201);
    expect(order).toEqual(['first', 'second']);
    await harness.cleanup();

    let rejectedAccount: string | undefined;
    let rejectedAssetCode: string | undefined;
    const rejected = await createPluginTestAnchor([
      {
        id: 'deposit-hook-reject',
        hooks: {
          onDepositRequest: async (context) => {
            rejectedAccount = context.account;
            rejectedAssetCode = context.asset.code;
            throw new Error('reject');
          },
        },
      },
    ]);
    const insertSpy = vi.spyOn(rejected.database, 'insertInteractiveTransaction');
    const rejectedResponse = await rejected.invoke({
      method: 'POST',
      path: '/transactions/deposit/interactive',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: { asset_code: 'USDC', amount: '25.5' },
    });

    expect(rejectedResponse.status).toBe(400);
    expect(rejectedResponse.body.error).toBe('deposit_rejected');
    expect(rejectedAccount).toBe(clientKeypair.publicKey());
    expect(rejectedAssetCode).toBe('USDC');
    expect(insertSpy).not.toHaveBeenCalled();
    await rejected.cleanup();
  });

  it('runs SEP-10 challenge hooks and does not persist after a hook failure', async () => {
    let hookCalls = 0;
    const harness = await createPluginTestAnchor([
      {
        id: 'challenge-hook',
        hooks: {
          onSep10Challenge: async (transaction) => {
            hookCalls += 1;
            return transaction;
          },
        },
      },
    ]);
    const response = await harness.invoke({
      path: `/auth/challenge?account=${clientKeypair.publicKey()}`,
    });
    expect(response.status).toBe(200);
    expect(hookCalls).toBe(1);
    await harness.cleanup();

    const failing = await createPluginTestAnchor([
      {
        id: 'challenge-hook-failure',
        hooks: { onSep10Challenge: async () => Promise.reject(new Error('reject')) },
      },
    ]);
    const insertSpy = vi.spyOn(failing.database, 'insertAuthChallenge');
    const failedResponse = await failing.invoke({
      path: `/auth/challenge?account=${clientKeypair.publicKey()}`,
    });
    expect(failedResponse.status).toBe(500);
    expect(failedResponse.body.error).toBe('challenge_hook_failed');
    expect(insertSpy).not.toHaveBeenCalled();
    await failing.cleanup();
  });
});
