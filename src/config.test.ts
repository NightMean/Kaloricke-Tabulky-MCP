import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { loadConfig, loadKtConfig } from './config.js';
import { KtClient } from './kt/client.js';

test('domain configuration handles empty Compose values, aliases, and explicit precedence', t => {
  const originalEnv = process.env;
  t.after(() => { process.env = originalEnv; });
  const cases = [
    { domain: undefined, baseUrl: undefined, expected: 'kaloricketabulky.cz' },
    { domain: '', baseUrl: '', expected: 'kaloricketabulky.cz' },
    { domain: '  ', baseUrl: undefined, expected: 'kaloricketabulky.cz' },
    { domain: undefined, baseUrl: 'https://www.kaloricketabulky.sk', expected: 'https://www.kaloricketabulky.sk' },
    { domain: '', baseUrl: 'https://www.kaloricketabulky.sk', expected: 'https://www.kaloricketabulky.sk' },
    { domain: '  ', baseUrl: ' https://www.kaloricketabulky.sk/ ', expected: 'https://www.kaloricketabulky.sk/' },
    { domain: ' kaloricketabulky.sk ', baseUrl: 'https://www.kaloricketabulky.cz', expected: 'kaloricketabulky.sk' },
  ];
  for (const { domain, baseUrl, expected } of cases) {
    const environment: NodeJS.ProcessEnv = {
      KT_EMAIL: 'test@example.invalid', KT_PASSWORD: 'test',
      MCP_AUTH_PASSWORD: 'test-only-passphrase', PUBLIC_URL: 'https://mcp.example.invalid',
    };
    if (domain !== undefined) environment['KT_DOMAIN'] = domain;
    if (baseUrl !== undefined) environment['KT_BASE_URL'] = baseUrl;
    process.env = environment;
    const config = loadConfig();
    assert.equal(loadKtConfig().ktDomain, expected);
    assert.equal(config.ktDomain, expected);
    const client = new KtClient({ email: config.ktEmail, password: config.ktPassword, domain: config.ktDomain });
    assert.equal(client.baseUrl, expected.includes('.sk') ? 'https://www.kaloricketabulky.sk' : 'https://www.kaloricketabulky.cz');
  }
});

test('HTTP configuration still requires HTTPS and its OAuth passphrase', t => {
  const originalEnv = process.env;
  t.after(() => { process.env = originalEnv; });
  process.env = { KT_EMAIL: 'test@example.invalid', KT_PASSWORD: 'test' };
  assert.throws(() => loadConfig(), /Missing required environment variable PUBLIC_URL/);
  process.env['PUBLIC_URL'] = 'http://localhost:8092';
  assert.throws(() => loadConfig(), /must be an https/);
  process.env['PUBLIC_URL'] = 'https://mcp.example.invalid';
  assert.throws(() => loadConfig(), /Missing required environment variable MCP_AUTH_PASSWORD/);
  process.env['MCP_AUTH_PASSWORD'] = 'short';
  assert.throws(() => loadConfig(), /at least 12 characters/);
});

test('cloudflare-access auth mode validates team domain and audience without OAuth secrets', t => {
  const originalEnv = process.env;
  t.after(() => { process.env = originalEnv; });
  process.env = {
    KT_EMAIL: 'test@example.invalid',
    KT_PASSWORD: 'test',
    AUTH_MODE: 'cloudflare-access',
  };
  assert.throws(() => loadConfig(), /CF_ACCESS_TEAM_DOMAIN/);

  process.env['CF_ACCESS_TEAM_DOMAIN'] = 'http://team.cloudflareaccess.com';
  assert.throws(() => loadConfig(), /must use HTTPS/);

  process.env['CF_ACCESS_TEAM_DOMAIN'] = 'https://team.cloudflareaccess.com/';
  assert.throws(() => loadConfig(), /CF_ACCESS_AUD/);

  process.env['CF_ACCESS_AUD'] = 'aud-123';
  process.env['CF_ACCESS_ALLOWED_EMAILS'] = 'Owner@Example.com, second@example.com ';
  process.env['ALLOWED_HOSTS'] = 'kt-mcp.example.com, localhost:8092';
  const config = loadConfig();
  assert.equal(config.authMode, 'cloudflare-access');
  assert.equal(config.cloudflareAccess?.issuer, 'https://team.cloudflareaccess.com');
  assert.equal(config.cloudflareAccess?.jwksUrl, 'https://team.cloudflareaccess.com/cdn-cgi/access/certs');
  assert.deepEqual(config.cloudflareAccess?.allowedEmails, ['owner@example.com', 'second@example.com']);
  assert.deepEqual(config.allowedHosts, ['kt-mcp.example.com', 'localhost:8092']);
  assert.equal(config.mcpAuthPassword, undefined);

  process.env['AUTH_MODE'] = 'invalid';
  assert.throws(() => loadConfig(), /Invalid AUTH_MODE/);
});
