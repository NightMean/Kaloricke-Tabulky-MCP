import { strict as assert } from 'node:assert';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import {
  CloudflareAccessVerifier,
  CloudflareAuthError,
  createCloudflareAccessMiddleware,
  extractAccessToken,
} from './cloudflare.js';

function makeKey(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  return { kid, jwk, privateKey };
}

function makeJwt(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  kid: string,
  claims: Record<string, unknown>,
  alg = 'RS256',
): string {
  const header = Buffer.from(JSON.stringify({ alg, typ: 'JWT', kid })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = sign(
    'RSA-SHA256',
    Buffer.from(`${header}.${payload}`, 'ascii'),
    privateKey,
  ).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

const ISS = 'https://example.cloudflareaccess.com';
const AUD = 'aud-kt-123';
const JWKS_URL = `${ISS}/cdn-cgi/access/certs`;

test('Cloudflare Access verifier accepts valid token and matching email', async () => {
  const k1 = makeKey('k1');
  const nowMs = 1_700_000_000_000;
  const verifier = new CloudflareAccessVerifier({
    issuer: ISS,
    audience: AUD,
    jwksUrl: JWKS_URL,
    allowedEmails: ['owner@example.com'],
    nowMs: () => nowMs,
    fetchImpl: async () => new Response(JSON.stringify({ keys: [k1.jwk] }), { status: 200 }),
  });
  const token = makeJwt(k1.privateKey, k1.kid, {
    iss: ISS,
    aud: [AUD],
    exp: Math.floor(nowMs / 1000) + 300,
    email: 'Owner@Example.com',
  });
  const claims = await verifier.verifyToken(token);
  assert.equal(claims['email'], 'Owner@Example.com');
});

test('Cloudflare Access verifier rejects wrong audience, expiry, and disallowed email', async () => {
  const k1 = makeKey('k1');
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const verifier = new CloudflareAccessVerifier({
    issuer: ISS,
    audience: AUD,
    jwksUrl: JWKS_URL,
    allowedEmails: ['owner@example.com'],
    nowMs: () => nowMs,
    fetchImpl: async () => new Response(JSON.stringify({ keys: [k1.jwk] }), { status: 200 }),
  });

  const wrongAud = makeJwt(k1.privateKey, k1.kid, { iss: ISS, aud: 'other', exp: nowSec + 300 });
  await assert.rejects(
    () => verifier.verifyToken(wrongAud),
    (err: unknown) => err instanceof CloudflareAuthError && err.statusCode === 401,
  );

  const expired = makeJwt(k1.privateKey, k1.kid, { iss: ISS, aud: AUD, exp: nowSec - 60 });
  await assert.rejects(
    () => verifier.verifyToken(expired),
    (err: unknown) => err instanceof CloudflareAuthError && err.statusCode === 401,
  );

  const wrongEmail = makeJwt(k1.privateKey, k1.kid, {
    iss: ISS,
    aud: AUD,
    exp: nowSec + 300,
    email: 'intruder@example.com',
  });
  await assert.rejects(
    () => verifier.verifyToken(wrongEmail),
    (err: unknown) => err instanceof CloudflareAuthError && err.statusCode === 403,
  );
});

test('Cloudflare Access verifier refreshes JWKS on unknown kid and prefers header over cookie', async () => {
  const k1 = makeKey('k1');
  const k2 = makeKey('k2');
  let nowMs = 1_700_000_000_000;
  let fetches = 0;
  const verifier = new CloudflareAccessVerifier({
    issuer: ISS,
    audience: AUD,
    jwksUrl: JWKS_URL,
    minRefreshIntervalMs: 1000,
    nowMs: () => nowMs,
    fetchImpl: async () => {
      fetches += 1;
      return new Response(
        JSON.stringify({ keys: fetches === 1 ? [k1.jwk] : [k1.jwk, k2.jwk] }),
        { status: 200 },
      );
    },
  });

  await verifier.verifyToken(makeJwt(k1.privateKey, k1.kid, { iss: ISS, aud: AUD, exp: Math.floor(nowMs / 1000) + 300 }));
  assert.equal(fetches, 1);

  nowMs += 5000;
  await verifier.verifyToken(makeJwt(k2.privateKey, k2.kid, { iss: ISS, aud: AUD, exp: Math.floor(nowMs / 1000) + 300 }));
  assert.equal(fetches, 2);

  assert.equal(
    extractAccessToken({ 'cf-access-jwt-assertion': 'hdr', cookie: 'CF_Authorization=ck' }),
    'hdr',
  );
  assert.equal(extractAccessToken({ cookie: 'other=1; CF_Authorization=ck' }), 'ck');
});

test('Cloudflare Access middleware bypasses healthz and blocks unauthenticated /mcp', async () => {
  const k1 = makeKey('k1');
  const verifier = new CloudflareAccessVerifier({
    issuer: ISS,
    audience: AUD,
    jwksUrl: JWKS_URL,
    fetchImpl: async () => new Response(JSON.stringify({ keys: [k1.jwk] }), { status: 200 }),
  });
  const middleware = createCloudflareAccessMiddleware(verifier);

  let healthNext = false;
  await middleware(
    { path: '/healthz', headers: {} } as Parameters<typeof middleware>[0],
    {} as Parameters<typeof middleware>[1],
    () => { healthNext = true; },
  );
  assert.equal(healthNext, true);

  let statusCode = 0;
  const mockRes = {
    status(code: number) { statusCode = code; return this; },
    json() { return this; },
  };
  await middleware(
    { path: '/mcp', headers: {} } as Parameters<typeof middleware>[0],
    mockRes as unknown as Parameters<typeof middleware>[1],
    () => { assert.fail('next should not be called'); },
  );
  assert.equal(statusCode, 401);
});
