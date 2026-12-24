import { afterEach, describe, expect, it } from 'vitest';
import { config, configProblems, serverConfig } from './config.js';

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe('config', () => {
  it('applies defaults that match historical behaviour', () => {
    delete process.env.PORT;
    const c = config();
    expect(c.PORT).toBe(3001);
    expect(c.OLLAMA_MODEL).toBe('gemma4:e4b');
  });

  it('coerces numbers and booleans', () => {
    process.env.PORT = '4000';
    process.env.OLLAMA_ALLOW_REMOTE = 'true';
    const c = config();
    expect(c.PORT).toBe(4000);
    expect(c.OLLAMA_ALLOW_REMOTE).toBe(true);
  });

  it('falls back to the default for one invalid value and reports it', () => {
    process.env.PORT = 'not-a-port';
    process.env.OLLAMA_MODEL = 'test-model';
    expect(config().PORT).toBe(3001);
    expect(config().OLLAMA_MODEL).toBe('test-model');
    expect(configProblems().some((p) => p.startsWith('PORT:'))).toBe(true);
  });

  it('accepts a blank Ollama URL as disabled', () => {
    process.env.OLLAMA_URL = '  ';
    expect(config().OLLAMA_URL).toBeUndefined();
    expect(configProblems().some((p) => p.includes('OLLAMA_URL'))).toBe(false);
  });

  it('reports an invalid Ollama URL without logging its value', () => {
    process.env.OLLAMA_URL = 'invalid-url/secret-marker';
    expect(config().OLLAMA_URL).toBeUndefined();
    const problems = configProblems();
    expect(problems.some((p) => p.startsWith('OLLAMA_URL:'))).toBe(true);
    expect(problems.join('\n')).not.toContain('secret-marker');
  });

  it('flags missing auth in production', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.AUTH_USERNAME;
    delete process.env.AUTH_DISABLED;
    expect(configProblems().some((p) => p.includes('AUTH_USERNAME'))).toBe(true);
  });
});

describe('server startup', () => {
  function localEnv() {
    process.env = { NODE_ENV: 'development' };
  }

  it.each(['localhost', '127.0.0.1', '::1'])('permits local development on %s', (host) => {
    localEnv();
    process.env.HOST = host;
    expect(serverConfig().HOST).toBe(host);
  });

  it.each(['0.0.0.0', '::', '192.0.2.1', 'budget.example'])('requires complete credentials on %s', (host) => {
    localEnv();
    process.env.HOST = host;
    expect(serverConfig).toThrow(/AUTH_USERNAME/);
    process.env.AUTH_USERNAME = 'demo';
    expect(serverConfig).toThrow(/AUTH_PASSWORD/);
    process.env.AUTH_PASSWORD = 'demo';
    expect(serverConfig().HOST).toBe(host);
  });

  it('requires credentials in production unless explicitly disabled', () => {
    process.env = { NODE_ENV: 'production' };
    expect(serverConfig).toThrow(/Invalid server configuration/);
    process.env.HOST = '0.0.0.0';
    process.env.AUTH_DISABLED = 'true';
    expect(serverConfig().HOST).toBe('0.0.0.0');
  });

  it.each([{ NODE_ENV: 'prod' }, { PORT: 'bad' }, { AUTH_DISABLED: 'yes' }])(
    'rejects invalid settings before listening', (env) => {
      process.env = { ...env };
      expect(serverConfig).toThrow(/Invalid server configuration/);
    },
  );
});
