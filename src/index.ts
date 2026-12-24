/**
 * Entrypoint: an Express app serving the MCP endpoint plus the OAuth 2.1
 * authorization-server endpoints the Claude connector flow needs.
 *
 *   POST /mcp                                   the MCP endpoint (bearer-protected)
 *   /.well-known/oauth-protected-resource       RFC 9728 discovery
 *   /.well-known/oauth-authorization-server     RFC 8414 discovery
 *   /authorize /token /register /revoke         OAuth endpoints (from the SDK)
 *   GET /healthz                                liveness, unauthenticated
 */

import express, { type RequestHandler } from 'express';
import { join } from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { loadConfig } from './config.js';
import { KtClient } from './kt/client.js';
import { createMcpServer } from './mcp/server.js';
import { MCP_SCOPE, SingleUserOAuthProvider } from './auth/provider.js';
import { CloudflareAccessVerifier, createCloudflareAccessMiddleware } from './auth/cloudflare.js';

const config = loadConfig();
const mcpEndpoint = config.publicUrl ? new URL('/mcp', config.publicUrl) : null;

const kt = new KtClient({
  email: config.ktEmail,
  password: config.ktPassword,
  domain: config.ktDomain,
});

const app = express();
app.disable('x-powered-by');
// Trust exactly one hop — our own nginx — and no further. `true` would trust
// any X-Forwarded-For the caller sends, letting an attacker mint a fresh
// rate-limit bucket per request and defeat brute-force protection on
// /authorize. nginx overwrites that header with Cloudflare's verified client
// IP, so this resolves to the real caller.
app.set('trust proxy', 1);

if (config.allowedHosts.length > 0) {
  const allowedHosts = new Set(config.allowedHosts);
  app.use((req, res, next) => {
    if (req.path === '/healthz' || req.path === '/health') {
      next();
      return;
    }
    const host = (req.headers.host ?? '').trim().toLowerCase();
    if (!host || !allowedHosts.has(host)) {
      res.status(403).json({ error: 'Forbidden host.' });
      return;
    }
    next();
  });
}

if (config.authMode === 'oauth') {
  const ordinaryJson = express.json({ limit: '1mb' });
  // Image base64 needs a larger MCP body; authenticate before allocating it.
  app.use((req, res, next) => /^\/mcp\/?$/i.test(req.path) ? next() : ordinaryJson(req, res, next));
  app.use(express.urlencoded({ extended: false }));
}

/**
 * The MCP spec requires Origin validation to defend against DNS rebinding.
 * Browsers set Origin; server-side fetches do not, so only reject an Origin
 * that is present and foreign.
 */
if (config.publicUrl) {
  const expectedOrigin = config.publicUrl.origin;
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin !== undefined && origin !== expectedOrigin) {
      res.status(403).json({ jsonrpc: '2.0', error: { code: -32600, message: 'Forbidden origin' } });
      return;
    }
    next();
  });
}

app.get(['/healthz', '/health'], (_req, res) => {
  res.json({
    status: 'ok',
    ...(config.authMode === 'cloudflare-access' ? { authMode: config.authMode } : {}),
    ...(mcpEndpoint ? { endpoint: mcpEndpoint.href } : {}),
  });
});

let requireAuth: RequestHandler;
if (config.authMode === 'cloudflare-access') {
  const cf = config.cloudflareAccess!;
  const verifier = new CloudflareAccessVerifier({
    issuer: cf.issuer,
    audience: cf.audience,
    jwksUrl: cf.jwksUrl,
    allowedEmails: cf.allowedEmails,
  });
  requireAuth = createCloudflareAccessMiddleware(verifier);
} else {
  const publicUrl = config.publicUrl!;
  const endpoint = mcpEndpoint!;
  const provider = new SingleUserOAuthProvider(
    config.mcpAuthPassword!,
    join(config.stateDir, 'oauth-state.json'),
  );
  // OAuth authorization-server + protected-resource metadata and endpoints.
  // Must be mounted at the application root.
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: publicUrl,
      resourceServerUrl: endpoint,
      resourceName: 'CalTrack food logging',
      scopesSupported: [MCP_SCOPE],
    }),
  );
  requireAuth = requireBearerAuth({
    verifier: provider,
    requiredScopes: [MCP_SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(endpoint),
  });
}

/**
 * One MCP server and transport per request.
 *
 * The 2026-07-28 revision of Streamable HTTP removed protocol-level sessions,
 * so each POST is self-contained — statelessness is the intended shape here,
 * and it means a redeploy can never strand a half-open session.
 */
app.post('/mcp', requireAuth, express.json({ limit: '7mb' }), async (req, res) => {
  const server = createMcpServer(kt);

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error('[mcp] request failed:', error);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' } });
    }
  }
});

// Pre-2026-07-28 clients open a GET stream and DELETE sessions; this revision
// has neither.
app.all('/mcp', (_req, res) => {
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32601, message: 'Method not allowed' } });
});

app.listen(config.port, () => {
  console.log(`kt-mcp listening on :${config.port} (authMode=${config.authMode})`);
  if (mcpEndpoint) {
    console.log(`MCP endpoint (public): ${mcpEndpoint.href}`);
  }
});
