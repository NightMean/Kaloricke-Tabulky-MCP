/**
 * Defense-in-depth Cloudflare Access JWT verifier using Node.js built-in crypto.
 *
 * Validates Cf-Access-Jwt-Assertion (header) or CF_Authorization (cookie) with
 * cached RS256 JWKS, single-flight refresh on unknown kid, strict iss/aud/exp/nbf
 * checks, and an optional email allowlist.
 */

import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { RequestHandler } from 'express';

const CLOCK_SKEW_SECONDS = 30;
const DEFAULT_CACHE_TTL_MS = 3600 * 1000;
const MIN_REFRESH_INTERVAL_MS = 10 * 1000;

export class CloudflareAuthError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 401) {
    super(message);
    this.name = 'CloudflareAuthError';
    this.statusCode = statusCode;
  }
}

export interface CloudflareAccessVerifierOptions {
  issuer: string;
  audience: string;
  jwksUrl: string;
  allowedEmails?: readonly string[];
  cacheTtlMs?: number;
  minRefreshIntervalMs?: number;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

function base64UrlDecode(segment: string): Buffer {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

function decodeJwtPart(segment: string, label: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(base64UrlDecode(segment).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new CloudflareAuthError(`Malformed JWT ${label}.`, 401);
  }
}

function parseCookies(headerValue: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of headerValue.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

export function extractAccessToken(headers: IncomingHttpHeaders): string | null {
  const headerToken = headers['cf-access-jwt-assertion'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const cookieHeader = headers['cookie'];
  if (typeof cookieHeader === 'string' && cookieHeader.trim()) {
    const cookies = parseCookies(cookieHeader);
    if (cookies['CF_Authorization']) {
      return cookies['CF_Authorization'];
    }
  }
  return null;
}

export class CloudflareAccessVerifier {
  private readonly issuer: string;
  private readonly audience: string;
  private readonly jwksUrl: string;
  private readonly allowedEmails: Set<string>;
  private readonly cacheTtlMs: number;
  private readonly minRefreshIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  private keys = new Map<string, KeyObject>();
  private fetchedAtMs = -Infinity;
  private inflight: Promise<void> | null = null;

  constructor(options: CloudflareAccessVerifierOptions) {
    this.issuer = options.issuer.replace(/\/+$/, '');
    this.audience = options.audience;
    this.jwksUrl = options.jwksUrl;
    this.allowedEmails = new Set(
      (options.allowedEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean),
    );
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.minRefreshIntervalMs = options.minRefreshIntervalMs ?? MIN_REFRESH_INTERVAL_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private async refreshJwks(force: boolean): Promise<void> {
    const now = this.nowMs();
    if (!force && this.keys.size > 0 && now - this.fetchedAtMs < this.cacheTtlMs) {
      return;
    }
    if (force && this.keys.size > 0 && now - this.fetchedAtMs < this.minRefreshIntervalMs) {
      return;
    }
    if (this.inflight) {
      await this.inflight;
      return;
    }
    this.inflight = (async () => {
      const response = await this.fetchImpl(this.jwksUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        throw new Error(`JWKS fetch failed with HTTP ${response.status}`);
      }
      const data = (await response.json()) as { keys?: unknown };
      if (!data || !Array.isArray(data.keys)) {
        throw new Error('JWKS response missing keys array');
      }
      const nextKeys = new Map<string, KeyObject>();
      for (const entry of data.keys) {
        if (!entry || typeof entry !== 'object') continue;
        const jwk = entry as JsonWebKey & { kid?: unknown };
        if (typeof jwk.kid === 'string' && jwk.kty === 'RSA') {
          nextKeys.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
        }
      }
      if (nextKeys.size === 0) {
        throw new Error('JWKS response contained no usable RSA keys');
      }
      this.keys = nextKeys;
      this.fetchedAtMs = this.nowMs();
    })().finally(() => {
      this.inflight = null;
    });
    await this.inflight;
  }

  private async getKey(kid: string): Promise<KeyObject | null> {
    await this.refreshJwks(false);
    const cached = this.keys.get(kid);
    if (cached) return cached;
    await this.refreshJwks(true);
    return this.keys.get(kid) ?? null;
  }

  async verifyToken(token: string): Promise<Record<string, unknown>> {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new CloudflareAuthError('Malformed JWT structure.', 401);
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const header = decodeJwtPart(headerB64!, 'header');
    if (header['alg'] !== 'RS256') {
      throw new CloudflareAuthError('Unsupported JWT algorithm.', 401);
    }
    const kid = header['kid'];
    if (typeof kid !== 'string' || !kid) {
      throw new CloudflareAuthError('JWT missing key identifier (kid).', 401);
    }

    let publicKey: KeyObject | null;
    try {
      publicKey = await this.getKey(kid);
    } catch {
      throw new CloudflareAuthError('Unable to fetch Cloudflare Access signing keys.', 401);
    }
    if (!publicKey) {
      throw new CloudflareAuthError('Unknown JWT signing key.', 401);
    }

    const signedData = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
    const signature = base64UrlDecode(sigB64!);
    if (!verify('RSA-SHA256', signedData, publicKey, signature)) {
      throw new CloudflareAuthError('Invalid JWT signature.', 401);
    }

    const claims = decodeJwtPart(payloadB64!, 'payload');
    const nowSec = Math.floor(this.nowMs() / 1000);

    if (claims['iss'] !== this.issuer) {
      throw new CloudflareAuthError('Invalid JWT issuer.', 401);
    }
    const aud = claims['aud'];
    const audMatches = Array.isArray(aud) ? aud.includes(this.audience) : aud === this.audience;
    if (!audMatches) {
      throw new CloudflareAuthError('Invalid JWT audience.', 401);
    }
    const exp = claims['exp'];
    if (typeof exp !== 'number' || nowSec >= exp + CLOCK_SKEW_SECONDS) {
      throw new CloudflareAuthError('JWT has expired.', 401);
    }
    const nbf = claims['nbf'];
    if (typeof nbf === 'number' && nowSec + CLOCK_SKEW_SECONDS < nbf) {
      throw new CloudflareAuthError('JWT is not yet valid.', 401);
    }

    if (this.allowedEmails.size > 0) {
      const rawEmail = claims['email'];
      const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
      if (!email || !this.allowedEmails.has(email)) {
        throw new CloudflareAuthError('Authenticated user is not authorized.', 403);
      }
    }

    return claims;
  }
}

export function createCloudflareAccessMiddleware(verifier: CloudflareAccessVerifier): RequestHandler {
  return async (req, res, next) => {
    if (req.path === '/healthz' || req.path === '/health') {
      next();
      return;
    }
    const token = extractAccessToken(req.headers);
    if (!token) {
      res.status(401).json({ error: 'Missing Cloudflare Access token.' });
      return;
    }
    try {
      await verifier.verifyToken(token);
      next();
    } catch (error) {
      if (error instanceof CloudflareAuthError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(401).json({ error: 'Authentication failed.' });
    }
  };
}
