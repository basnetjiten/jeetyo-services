import * as crypto from 'crypto';

export function randomString(length: number): string {
  return crypto
    .randomBytes(Math.ceil(length / 2))
    .toString('hex')
    .slice(0, length);
}

export function generateOtpCode(): number {
  if (process.env.USE_STATIC_OTP === 'true' && process.env.NODE_ENV !== 'production') {
    return 123456;
  }
  return crypto.randomInt(100000, 1000000);
}

export function isAllowedExt(filename: string, extensions: string[]): boolean {
  const ext = filename.substring(filename.lastIndexOf('.') + 1);
  if (!extensions.length) return true;
  return Boolean(ext && extensions.includes(ext.toLowerCase()));
}
