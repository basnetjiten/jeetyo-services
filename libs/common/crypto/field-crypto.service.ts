import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto';
import { Global, Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ErrorCode } from '../enums/error-code.enum';
import { AppException } from '../exceptions/app.exception';

/**
 * Application-layer field encryption for KYC secrets (bank account numbers, document numbers).
 *
 * - AES-256-GCM, random 96-bit IV, 128-bit auth tag. Format: `v1:<iv b64>:<tag b64>:<ciphertext b64>`.
 *   The version prefix allows key rotation later (v2 = new key) without a data migration.
 * - Identifiers are fingerprinted with HMAC-SHA256 (separate key) so the database can detect one
 *   payout account shared by several users without ever storing the raw number.
 * - Keys never live in the database: KYC_ENCRYPTION_KEY / KYC_HASH_KEY (base64, 32 bytes).
 */
@Injectable()
export class FieldCryptoService {
  private readonly encKey?: Buffer;
  private readonly hashKey?: Buffer;

  constructor(config: ConfigService) {
    this.encKey = FieldCryptoService.parseKey(config.get<string>('KYC_ENCRYPTION_KEY'));
    this.hashKey = FieldCryptoService.parseKey(config.get<string>('KYC_HASH_KEY'));
  }

  static parseKey(raw?: string): Buffer | undefined {
    if (!raw) return undefined;
    const key = Buffer.from(raw, 'base64');
    return key.length === 32 ? key : undefined;
  }

  isConfigured(): boolean {
    return Boolean(this.encKey && this.hashKey);
  }

  encrypt(plaintext: string): string {
    const key = this.requireKey(this.encKey, 'KYC_ENCRYPTION_KEY');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
  }

  decrypt(payload: string): string {
    const key = this.requireKey(this.encKey, 'KYC_ENCRYPTION_KEY');
    const [version, ivB64, tagB64, ctB64] = (payload || '').split(':');
    if (version !== 'v1' || !ivB64 || !tagB64 || ctB64 === undefined) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, 'Unsupported encrypted payload.');
    }
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(ctB64, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  }

  /** Deterministic fingerprint of a normalized identifier (lowercase, no spaces/dashes). */
  fingerprint(identifier: string): string {
    const key = this.requireKey(this.hashKey, 'KYC_HASH_KEY');
    const normalized = identifier.toLowerCase().replace(/[\s-]/g, '');
    return createHmac('sha256', key).update(normalized).digest('hex');
  }

  private requireKey(key: Buffer | undefined, name: string): Buffer {
    if (!key) {
      throw new AppException(
        ErrorCode.INTERNAL_ERROR,
        `${name} is not configured (base64-encoded 32 bytes).`,
      );
    }
    return key;
  }
}

@Global()
@Module({
  providers: [FieldCryptoService],
  exports: [FieldCryptoService],
})
export class FieldCryptoModule {}

/** Last 4 characters, for display ("•••• 1234"). */
export const last4 = (value: string): string => value.replace(/\s/g, '').slice(-4);
