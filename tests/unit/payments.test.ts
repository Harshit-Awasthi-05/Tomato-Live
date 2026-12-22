import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../../src/common/errors.js';
import {
  parseSignatureHeader,
  verifyWebhookSignature,
} from '../../src/modules/payments/payments.service.js';

const SECRET = 'whsec_aiopen_r2_test';

function sign(raw: Buffer, t: number, secret = SECRET): string {
  const payload = Buffer.concat([Buffer.from(`${t}.`, 'utf8'), raw]);
  const v1 = createHmac('sha256', secret).update(payload).digest('hex');
  return `t=${t},v1=${v1}`;
}

describe('payment webhook signature verification (unit)', () => {
  it('verifies raw bytes with unusual whitespace and uppercase hex', () => {
    const raw = Buffer.from(
      '{\n  "id" : "evt_1",\n  "type": "payment.succeeded"\n}',
      'utf8',
    );
    const now = 1_700_000_000;
    const header = sign(raw, now).toUpperCase().replace('T=', 't=').replace('V1=', 'v1=');
    expect(verifyWebhookSignature(header, raw, SECRET, now)).toBe(now);
  });

  it('rejects duplicate t or v1, non-digit t, non-64-hex v1, and logs reason only', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const raw = Buffer.from('{"id":"evt_1"}', 'utf8');
    const now = 1_700_000_000;
    const valid = sign(raw, now);

    try {
      expect(() => parseSignatureHeader(undefined)).toThrow(AppError);
      expect(() => parseSignatureHeader(`${valid},t=${now}`)).toThrow(AppError);
      expect(() => parseSignatureHeader(`${valid},v1=${'a'.repeat(64)}`)).toThrow(
        AppError,
      );
      expect(() =>
        parseSignatureHeader(`t=123abc,v1=${'a'.repeat(64)}`),
      ).toThrow(AppError);
      expect(() => parseSignatureHeader(`t=${now},v1=deadbeef`)).toThrow(
        AppError,
      );

      const logged = warnSpy.mock.calls.flat().join(' ');
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toContain('evt_1');
      expect(logged).not.toContain('deadbeef');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('rejects old and future timestamps (> 300s drift)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const raw = Buffer.from('{"id":"evt_1"}', 'utf8');
    const now = 1_700_000_000;

    try {
      expect(() =>
        verifyWebhookSignature(sign(raw, now - 301), raw, SECRET, now),
      ).toThrow(/window/);
      expect(() =>
        verifyWebhookSignature(sign(raw, now + 301), raw, SECRET, now),
      ).toThrow(/window/);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
