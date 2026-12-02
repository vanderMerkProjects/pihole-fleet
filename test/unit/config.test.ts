import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, parsePiholeInstances, validateConfig } from '../../src/server/config.js';

describe('config', () => {
  it('parses PIHOLE_INSTANCES like the mcp server', () => {
    expect(parsePiholeInstances('a|http://10.0.0.2/|pw|with|pipes, b|http://10.0.0.3/api|')).toEqual([
      { name: 'a', url: 'http://10.0.0.2', password: 'pw|with|pipes', insecureTls: false },
      { name: 'b', url: 'http://10.0.0.3', password: '', insecureTls: false },
    ]);
  });

  it('keeps spaces in instance passwords and refuses a name twice in one source', () => {
    expect(parsePiholeInstances(' a | http://a | secret ,b|http://b|pw')).toEqual([
      { name: 'a', url: 'http://a', password: ' secret ', insecureTls: false },
      { name: 'b', url: 'http://b', password: 'pw', insecureTls: false },
    ]);
    expect(() => loadConfig({ PIHOLE_INSTANCES: 'a|http://a|x,a|http://b|y' })).toThrow(/Duplicate instance name "a" in PIHOLE_INSTANCES/);
    const dir = mkdtempSync(join(tmpdir(), 'pf-'));
    const file = join(dir, 'config.yml');
    writeFileSync(file, 'instances:\n  - { name: a, url: http://a }\n  - { name: a, url: http://b }\n');
    expect(() => loadConfig({ CONFIG_FILE: file })).toThrow(/Duplicate instance name "a" in CONFIG_FILE/);
    // The same name in YAML and the environment is the documented override.
    writeFileSync(file, 'instances:\n  - { name: a, url: http://a }\n');
    expect(loadConfig({ CONFIG_FILE: file, PIHOLE_INSTANCES: 'a|http://b|y' }).instances.map((i) => i.url)).toEqual(['http://b']);
  });

  it('merges YAML instances with env (env wins, keeps YAML-only options)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-'));
    const pwFile = join(dir, 'pw');
    writeFileSync(pwFile, 'from-file\n');
    const file = join(dir, 'config.yml');
    writeFileSync(
      file,
      `instances:
  - name: a
    url: https://a.lan
    passwordFile: ${JSON.stringify(pwFile)}
    insecureTls: true
  - name: b
    url: http://b.lan
    password: yaml-pw
settingsDiff:
  ignore: [dhcp.*]
`
    );
    const cfg = loadConfig({ CONFIG_FILE: file, PIHOLE_INSTANCES: 'b|http://b2.lan|env-pw', AUTH_DISABLED: 'true' });
    expect(cfg.instances).toEqual([
      { name: 'a', url: 'https://a.lan', password: 'from-file', insecureTls: true, dnsAddress: undefined },
      { name: 'b', url: 'http://b2.lan', password: 'env-pw', insecureTls: false, dnsAddress: undefined },
    ]);
    expect(cfg.settingsDiff.ignore).toContain('dhcp.*');
    expect(cfg.settingsDiff.ignore).toContain('dns.interface');
  });

  it('accepts an argon2 hash with doubled $ (Compose / Portainer form)', () => {
    const phc = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
    const doubled = phc.replaceAll('$', '$$$$');
    expect(loadConfig({ ADMIN_PASSWORD_HASH: doubled }).auth.local?.passwordHash).toBe(phc);
    expect(loadConfig({ ADMIN_PASSWORD_HASH: phc }).auth.local?.passwordHash).toBe(phc);
  });

  it('fails closed when no auth method is configured', () => {
    const cfg = loadConfig({ PIHOLE_INSTANCES: 'a|http://a|' });
    expect(validateConfig(cfg).join(' ')).toMatch(/No authentication configured/);
  });

  it('refuses AUTH_DISABLED together with a sign-in method', () => {
    const cfg = loadConfig({ PIHOLE_INSTANCES: 'a|http://a|', AUTH_DISABLED: 'true', CF_ACCESS_TEAM_DOMAIN: 'myteam', CF_ACCESS_AUD: 'aud' });
    expect(validateConfig(cfg).join(' ')).toMatch(/AUTH_DISABLED=true is set together with a sign-in method/);
    expect(validateConfig(loadConfig({ PIHOLE_INSTANCES: 'a|http://a|', AUTH_DISABLED: 'true' }))).toEqual([]);
  });

  it('requires a long session secret for local login', () => {
    const cfg = loadConfig({ PIHOLE_INSTANCES: 'a|http://a|', ADMIN_PASSWORD_HASH: '$argon2id$x', SESSION_SECRET: 'short' });
    expect(validateConfig(cfg).join(' ')).toMatch(/SESSION_SECRET/);
  });

  it('accepts CF Access alone and expands a bare team name', () => {
    const cfg = loadConfig({ PIHOLE_INSTANCES: 'a|http://a|', CF_ACCESS_TEAM_DOMAIN: 'myteam', CF_ACCESS_AUD: 'aud' });
    expect(validateConfig(cfg)).toEqual([]);
    expect(cfg.auth.cfAccess?.teamDomain).toBe('myteam.cloudflareaccess.com');
  });

  it('uses secure cookies for https base URLs', () => {
    expect(loadConfig({ BASE_URL: 'https://x.example' }).cookieSecure).toBe(true);
    expect(loadConfig({ BASE_URL: 'http://localhost:8080' }).cookieSecure).toBe(false);
  });
});
