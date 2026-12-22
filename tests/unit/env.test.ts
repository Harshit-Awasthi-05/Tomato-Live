import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env.js';

const validBase = {
  DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'a-very-long-random-secret-at-least-32-chars',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
};

describe('parseEnv', () => {
  it('applies defaults for PORT, EVAL_HOOKS_ENABLED, and TRUST_PROXY', () => {
    const parsed = parseEnv(validBase);
    expect(parsed.PORT).toBe(3000);
    expect(parsed.EVAL_HOOKS_ENABLED).toBe(false);
    expect(parsed.TRUST_PROXY).toBe(false);
    expect(parsed.LLM_API_KEY).toBeUndefined();
    expect(parsed.LLM_MODEL).toBe('gemini-3.5-flash-lite');
  });

  it('treats empty LLM_API_KEY and LLM_MODEL as unset/default', () => {
    const parsed = parseEnv({
      ...validBase,
      LLM_API_KEY: '   ',
      LLM_MODEL: '',
    });
    expect(parsed.LLM_API_KEY).toBeUndefined();
    expect(parsed.LLM_MODEL).toBe('gemini-3.5-flash-lite');
  });

  it('accepts PORT=0 for ephemeral port assignment', () => {
    const parsed = parseEnv({ ...validBase, PORT: '0' });
    expect(parsed.PORT).toBe(0);
  });

  it('rejects non-numeric PORT=abc', () => {
    expect(() => parseEnv({ ...validBase, PORT: 'abc' })).toThrow(/PORT/);
  });

  it('parses EVAL_HOOKS_ENABLED=true as boolean true', () => {
    const parsed = parseEnv({ ...validBase, EVAL_HOOKS_ENABLED: 'true' });
    expect(parsed.EVAL_HOOKS_ENABLED).toBe(true);
  });

  it('rejects invalid EVAL_HOOKS_ENABLED values', () => {
    expect(() =>
      parseEnv({ ...validBase, EVAL_HOOKS_ENABLED: 'yes' }),
    ).toThrow(/EVAL_HOOKS_ENABLED/);
  });

  it('rejects JWT_SECRET shorter than 32 characters', () => {
    expect(() =>
      parseEnv({ ...validBase, JWT_SECRET: 'too-short' }),
    ).toThrow(/JWT_SECRET/);
  });

  it('rejects missing required variables', () => {
    expect(() => parseEnv({})).toThrow(/DATABASE_URL/);
  });
});

