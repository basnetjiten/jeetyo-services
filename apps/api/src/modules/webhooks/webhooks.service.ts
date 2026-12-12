import { Injectable } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { ErrorCode } from '@app/common';
import { AppException } from '@app/common/exceptions/app.exception';
import { ProvidersRepository } from '@app/data-access';

export interface PostbackInput {
  provider: string;
  txId: string;
  userId: string;
  offerId?: string;
  payoutCoins: number;
  signature?: string;
  headerSignature?: string;
  ip?: string;
  rawPayload: Record<string, unknown>;
}

@Injectable()
export class WebhooksService {
  constructor(private readonly providersRepo: ProvidersRepository) {}

  private timingSafeEqualsHex(a: string, b: string): boolean {
    const normA = a.trim().toLowerCase();
    const normB = b.trim().toLowerCase();
    if (!normA || normA.length !== normB.length) {
      return false;
    }
    return timingSafeEqual(Buffer.from(normA, 'utf8'), Buffer.from(normB, 'utf8'));
  }

  /**
   * Verifies vendor webhook HMAC-SHA256 or legacy MD5 signatures using constant-time comparison.
   */
  verifyVendorSignature(
    secret: string,
    txId: string,
    userId: string,
    payoutCoins: number,
    candidateSig: string,
  ): boolean {
    if (!secret || !candidateSig) return false;

    const candidates = [
      createHmac('sha256', secret).update(`${txId}:${userId}:${payoutCoins}`).digest('hex'),
      createHmac('sha256', secret).update(txId).digest('hex'),
      createHash('md5').update(`${userId}-${txId}-${secret}`).digest('hex'),
      createHash('md5').update(`${txId}${secret}`).digest('hex'),
    ];

    return candidates.some((expected) => this.timingSafeEqualsHex(expected, candidateSig));
  }

  async handleProviderPostback(input: PostbackInput) {
    const code = input.provider.trim().toLowerCase();
    const provider = await this.providersRepo.getProviderWithSecrets(code);

    if (!provider) {
      throw new AppException(ErrorCode.NOT_FOUND, `Unknown provider: ${code}`);
    }
    if (!provider.is_enabled) {
      throw new AppException(ErrorCode.PROVIDER_DISABLED);
    }

    if (Array.isArray(provider.ip_allowlist) && provider.ip_allowlist.length > 0 && input.ip) {
      if (!provider.ip_allowlist.includes(input.ip)) {
        throw new AppException(ErrorCode.FORBIDDEN, 'Postback source IP not allowlisted.');
      }
    }

    if (
      !input.txId ||
      !input.userId ||
      !Number.isInteger(input.payoutCoins) ||
      input.payoutCoins <= 0
    ) {
      throw new AppException(
        ErrorCode.VALIDATION_ERROR,
        'Postback requires valid transaction ID, user UUID, and positive integer coins.',
      );
    }

    // Fail closed: a provider without a configured secret can never credit coins.
    const sig = input.headerSignature || input.signature || '';
    if (!provider.secret_key) {
      throw new AppException(
        ErrorCode.INVALID_SIGNATURE,
        'Provider has no signing secret configured.',
      );
    }
    const valid = this.verifyVendorSignature(
      provider.secret_key,
      input.txId,
      input.userId,
      input.payoutCoins,
      sig,
    );
    if (!valid) {
      throw new AppException(ErrorCode.INVALID_SIGNATURE);
    }

    return this.providersRepo.processPostback({
      providerCode: code,
      providerTxId: input.txId,
      userId: input.userId,
      offerId: input.offerId,
      payoutCoins: input.payoutCoins,
      rawPayload: input.rawPayload,
      signatureValid: true,
    });
  }

  async handleAdmobSsv(input: PostbackInput) {
    // AdMob SSV uses a different verification flow
    // This is handled in the controller, we just delegate to processPostback
    return this.providersRepo.processPostback({
      providerCode: 'admob_ssv',
      providerTxId: input.txId,
      userId: input.userId,
      offerId: input.offerId,
      payoutCoins: input.payoutCoins,
      rawPayload: input.rawPayload,
      signatureValid: false, // Verified separately in controller
    });
  }
}
