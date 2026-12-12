import { randomBytes, scrypt, timingSafeEqual } from 'crypto';
import { promisify } from 'util';

const scryptAsync = promisify(scrypt);
const KEY_LENGTH = 64;

/**
 * Password hashing utility using Node built-in
 * scrypt (no native compiler required in Docker).
 */
export class HashHelper {
  static async createHash(plainText: string): Promise<string> {
    const salt = randomBytes(16).toString('hex');
    const derived = (await scryptAsync(plainText, salt, KEY_LENGTH)) as Buffer;
    return `${salt}:${derived.toString('hex')}`;
  }

  static async compare(plainText: string, storedHash: string): Promise<boolean> {
    const [salt, keyHex] = String(storedHash || '').split(':');
    if (!salt || !keyHex) return false;
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derived = (await scryptAsync(plainText, salt, KEY_LENGTH)) as Buffer;
    if (keyBuf.length !== derived.length) return false;
    return timingSafeEqual(keyBuf, derived);
  }
}
