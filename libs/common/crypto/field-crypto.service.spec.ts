import { randomBytes } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { FieldCryptoService, last4 } from './field-crypto.service';

const config = (values: Record<string, string | undefined>) =>
  ({ get: (k: string) => values[k] }) as unknown as ConfigService;
const KEYS = {
  KYC_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  KYC_HASH_KEY: randomBytes(32).toString('base64'),
};

describe('FieldCryptoService', () => {
  const svc = new FieldCryptoService(config(KEYS));

  it('round-trips and uses a fresh IV every time', () => {
    const a = svc.encrypt('0123456789012345');
    const b = svc.encrypt('0123456789012345');
    expect(a).not.toEqual(b);
    expect(a.startsWith('v1:')).toBe(true);
    expect(svc.decrypt(a)).toBe('0123456789012345');
  });

  it('rejects tampered ciphertext (GCM auth tag)', () => {
    const [v, iv, tag, ct] = svc.encrypt('secret').split(':');
    const flipped = Buffer.from(ct, 'base64');
    flipped[0] ^= 0xff;
    expect(() => svc.decrypt([v, iv, tag, flipped.toString('base64')].join(':'))).toThrow();
  });

  it('fingerprints deterministically after normalization', () => {
    expect(svc.fingerprint('98-0000 0001')).toBe(svc.fingerprint('9800000001'));
    expect(svc.fingerprint('9800000001')).not.toBe(svc.fingerprint('9800000002'));
    expect(svc.fingerprint('9800000001')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fails clearly when keys are missing or the wrong size', () => {
    const bad = new FieldCryptoService(config({ KYC_ENCRYPTION_KEY: 'c2hvcnQ=' }));
    expect(bad.isConfigured()).toBe(false);
    expect(() => bad.encrypt('x')).toThrow(/KYC_ENCRYPTION_KEY/);
    expect(() => bad.fingerprint('x')).toThrow(/KYC_HASH_KEY/);
  });

  it('last4 ignores whitespace', () => {
    expect(last4('0123 4567 8901')).toBe('8901');
  });
});
