/**
 * Configuration is entirely environment-driven and validated at boot, so a
 * missing secret fails the container immediately rather than at first use.
 */

export type AuthMode = 'oauth' | 'cloudflare-access';

export interface CloudflareAccessConfig {
  teamDomain: string;
  audience: string;
  issuer: string;
  jwksUrl: string;
  allowedEmails: string[];
}

export interface KtConfig {
  ktEmail: string;
  ktPassword: string;
  ktDomain: string;
}

export interface Config extends KtConfig {
  authMode: AuthMode;
  mcpAuthPassword?: string;
  publicUrl?: URL;
  cloudflareAccess?: CloudflareAccessConfig;
  allowedHosts: string[];
  port: number;
  stateDir: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function parseCsv(raw: string | undefined, lower = false): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => (lower ? entry.toLowerCase() : entry));
}

function parseAuthMode(raw: string | undefined): AuthMode {
  const value = (raw ?? 'oauth').trim().toLowerCase();
  if (value === '' || value === 'oauth') return 'oauth';
  if (value === 'cloudflare-access') return 'cloudflare-access';
  throw new Error(
    `Invalid AUTH_MODE "${raw}"; expected "oauth" or "cloudflare-access"`,
  );
}

function parsePublicUrl(raw: string): URL {
  const publicUrl = new URL(raw);
  if (publicUrl.protocol !== 'https:') {
    throw new Error('PUBLIC_URL must be an https:// URL — OAuth and MCP both require TLS');
  }
  // The OAuth issuer must have no query or fragment, and we compare it against
  // the RFC 8707 resource identifier, so normalise away a trailing slash.
  publicUrl.search = '';
  publicUrl.hash = '';
  if (publicUrl.pathname === '/') publicUrl.pathname = '';
  return publicUrl;
}

function normalizeTeamDomain(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('http://')) {
    throw new Error('CF_ACCESS_TEAM_DOMAIN must use HTTPS, not HTTP');
  }
  return trimmed.replace(/^https:\/\//, '').replace(/\/+$/, '');
}

/** Local stdio needs only the upstream account, independently of HTTP/OAuth. */
export function loadKtConfig(): KtConfig {
  return {
    ktEmail: required('KT_EMAIL'),
    ktPassword: required('KT_PASSWORD'),
    ktDomain: process.env['KT_DOMAIN']?.trim() || process.env['KT_BASE_URL']?.trim() || 'kaloricketabulky.cz',
  };
}

export function loadConfig(): Config {
  const authMode = parseAuthMode(process.env['AUTH_MODE']);
  const port = Number(process.env['PORT'] ?? 8092);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535, got "${process.env['PORT']}"`);
  }

  const allowedHosts = parseCsv(process.env['ALLOWED_HOSTS'], true);
  // Docker sets /data explicitly; the bare-metal default must be writable
  // by an unprivileged local dev run.
  const stateDir = process.env['STATE_DIR'] ?? './data';

  if (authMode === 'cloudflare-access') {
    const rawDomain = required('CF_ACCESS_TEAM_DOMAIN');
    const teamDomain = normalizeTeamDomain(rawDomain);
    if (!teamDomain) {
      throw new Error('Missing required environment variable CF_ACCESS_TEAM_DOMAIN');
    }
    const audience = required('CF_ACCESS_AUD').trim();
    const rawPublicUrl = process.env['PUBLIC_URL']?.trim();
    const issuer = `https://${teamDomain}`;
    return {
      ...loadKtConfig(),
      authMode,
      publicUrl: rawPublicUrl ? parsePublicUrl(rawPublicUrl) : undefined,
      cloudflareAccess: {
        teamDomain,
        audience,
        issuer,
        jwksUrl: `${issuer}/cdn-cgi/access/certs`,
        allowedEmails: parseCsv(process.env['CF_ACCESS_ALLOWED_EMAILS'], true),
      },
      allowedHosts,
      port,
      stateDir,
    };
  }

  const publicUrl = parsePublicUrl(required('PUBLIC_URL'));
  const mcpAuthPassword = required('MCP_AUTH_PASSWORD');
  if (mcpAuthPassword.length < 12) {
    throw new Error('MCP_AUTH_PASSWORD must be at least 12 characters — this guards a public endpoint');
  }

  return {
    ...loadKtConfig(),
    authMode,
    mcpAuthPassword,
    publicUrl,
    allowedHosts,
    port,
    stateDir,
  };
}
