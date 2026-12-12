import { createHash, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FieldCryptoService, last4 } from '@app/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { KycProfileRecord, KycRepository } from '@app/data-access';
import { SavePayoutAccountsDto, SubmitKycDto } from './dto/kyc.dto';
import { SMS_SENDER, SmsSender } from './sms/sms.sender';

export const OTP_TTL_SECONDS = 300;
export const OTP_MAX_SENDS_PER_WINDOW = 3;
export const OTP_SEND_WINDOW_MINUTES = 15;
export const OTP_MAX_ATTEMPTS = 5;
export const KYC_MIN_AGE_YEARS = 16;

/** '+977-9812345678' → '9812345678' */
export function normalizeNepalPhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  return digits.length === 13 && digits.startsWith('977') ? digits.slice(3) : digits;
}

const mask = (v: string | null) => (v ? `${v.slice(0, 2)}******${v.slice(-2)}` : null);
/** 'ramthapa@gmail.com' → 'ra****pa@gmail.com'; 'name@okaxis' → 'na****me@okaxis'. */
export const maskHandle = (v: string | null) => {
  if (!v) return null;
  const at = v.lastIndexOf('@');
  if (at <= 0) return mask(v);
  const local = v.slice(0, at);
  const shown = local.length <= 4 ? `${local.slice(0, 1)}***` : `${local.slice(0, 2)}****${local.slice(-2)}`;
  return `${shown}${v.slice(at)}`;
};
const hashOtp = (id: string, code: string) =>
  createHash('sha256').update(`${id}:${code}`).digest('hex');

@Injectable()
export class KycService {
  private readonly exposeStubOtp: boolean;

  constructor(
    private readonly kycRepo: KycRepository,
    private readonly crypto: FieldCryptoService,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
    config: ConfigService,
  ) {
    // Dev convenience only: echo OTP when SMS is stubbed AND not production.
    this.exposeStubOtp = this.sms.isStub && config.get<string>('APP_ENV') !== 'production';
  }

  // ── Read ────────────────────────────────────────────────────────────────────
  async getStatus(userId: string) {
    return this.present(await this.kycRepo.getProfile(userId));
  }

  present(p: KycProfileRecord | null) {
    const hasPayout = Boolean(
      p?.wallet_esewa_id ||
        p?.wallet_khalti_id ||
        p?.bank_account_number_encrypted ||
        p?.paypal_email ||
        p?.upi_id,
    );
    return {
      level: p?.level ?? 'none',
      review_status: p?.review_status ?? 'not_submitted',
      phone: mask(p?.phone ?? null),
      phone_verified: p?.phone_verified ?? false,
      payout_accounts: {
        esewa: p?.wallet_esewa_id ? { id_masked: mask(p.wallet_esewa_id) } : null,
        khalti: p?.wallet_khalti_id ? { id_masked: mask(p.wallet_khalti_id) } : null,
        bank: p?.bank_account_number_encrypted
          ? {
              bank_name: p.bank_name,
              account_name: p.bank_account_name,
              last4: p.bank_account_last4,
            }
          : null,
        paypal: p?.paypal_email ? { email_masked: maskHandle(p.paypal_email) } : null,
        upi: p?.upi_id ? { id_masked: maskHandle(p.upi_id) } : null,
      },
      identity: {
        full_name: p?.full_name ?? null,
        document_type: p?.document_type ?? null,
        submitted_at: p?.submitted_at ?? null,
        verified_at: p?.verified_at ?? null,
        reject_reason: p?.reject_reason ?? null,
      },
      requirements: {
        phone_verified: p?.phone_verified ?? false,
        payout_account_added: hasPayout,
        documents_verified: p?.review_status === 'verified',
      },
    };
  }

  // ── Phone OTP (SMS vendor stubbed) ──────────────────────────────────────────
  async sendPhoneOtp(userId: string, rawPhone: string) {
    const phone = normalizeNepalPhone(rawPhone);
    if (await this.kycRepo.isPhoneVerifiedElsewhere(userId, phone)) {
      throw new AppException(ErrorCode.PHONE_IN_USE);
    }
    const since = new Date(Date.now() - OTP_SEND_WINDOW_MINUTES * 60_000).toISOString();
    if ((await this.kycRepo.countRecentOtps(userId, since)) >= OTP_MAX_SENDS_PER_WINDOW) {
      throw new AppException(ErrorCode.RATE_LIMITED, 'Too many codes requested. Try again later.');
    }

    const id = randomUUID();
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    await this.kycRepo.createOtp({
      id,
      userId,
      phone,
      codeHash: hashOtp(id, code),
      expiresAt: new Date(Date.now() + OTP_TTL_SECONDS * 1000).toISOString(),
    });
    await this.sms.send(
      phone,
      `Your Jeetyo verification code is ${code}. It expires in 5 minutes.`,
    );

    return {
      sent: true,
      expires_in: OTP_TTL_SECONDS,
      ...(this.exposeStubOtp ? { debug_code: code } : {}),
    };
  }

  async verifyPhoneOtp(userId: string, rawPhone: string, code: string) {
    const phone = normalizeNepalPhone(rawPhone);
    const otp = await this.kycRepo.latestOpenOtp(userId, phone);
    if (!otp || otp.attempts >= OTP_MAX_ATTEMPTS) {
      throw new AppException(ErrorCode.OTP_INVALID);
    }
    if (new Date(otp.expires_at).getTime() < Date.now()) {
      throw new AppException(ErrorCode.OTP_EXPIRED);
    }
    const expected = Buffer.from(otp.code_hash, 'hex');
    const actual = Buffer.from(hashOtp(otp.id, code), 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      await this.kycRepo.updateOtp(otp.id, { attempts: otp.attempts + 1 });
      throw new AppException(ErrorCode.OTP_INVALID);
    }

    await this.kycRepo.updateOtp(otp.id, { verified_at: new Date().toISOString() });
    const profile = await this.kycRepo.upsertProfile(userId, { phone, phone_verified: true });
    return this.present(profile);
  }

  // ── Payout accounts ─────────────────────────────────────────────────────────
  async savePayoutAccounts(userId: string, dto: SavePayoutAccountsDto) {
    const patch = this.payoutPatch(dto);
    if (Object.keys(patch).length === 0) {
      throw new AppException(ErrorCode.VALIDATION_ERROR, 'Provide esewa_id, khalti_id, bank, paypal_email or upi_id.');
    }
    return this.present(await this.kycRepo.upsertProfile(userId, patch));
  }

  private payoutPatch(dto: SavePayoutAccountsDto): Partial<KycProfileRecord> {
    const patch: Partial<KycProfileRecord> = {};
    if (dto.esewa_id) {
      const id = normalizeNepalPhone(dto.esewa_id);
      patch.wallet_esewa_id = id;
      patch.wallet_esewa_hash = this.crypto.fingerprint(`esewa:${id}`);
    }
    if (dto.khalti_id) {
      const id = normalizeNepalPhone(dto.khalti_id);
      patch.wallet_khalti_id = id;
      patch.wallet_khalti_hash = this.crypto.fingerprint(`khalti:${id}`);
    }
    if (dto.bank) {
      const number = dto.bank.account_number.replace(/\s/g, '');
      patch.bank_name = dto.bank.bank_name.trim();
      patch.bank_account_name = dto.bank.account_name.trim();
      patch.bank_account_number_encrypted = this.crypto.encrypt(number);
      patch.bank_account_last4 = last4(number);
      patch.bank_account_hash = this.crypto.fingerprint(
        `bank:${patch.bank_name.toLowerCase()}:${number}`,
      );
    }
    if (dto.paypal_email) {
      const email = dto.paypal_email.trim().toLowerCase();
      patch.paypal_email = email;
      patch.paypal_email_hash = this.crypto.fingerprint(`paypal:${email}`);
    }
    if (dto.upi_id) {
      const id = dto.upi_id.trim().toLowerCase();
      patch.upi_id = id;
      patch.upi_id_hash = this.crypto.fingerprint(`upi:${id}`);
    }
    return patch;
  }

  // ── Documents ───────────────────────────────────────────────────────────────
  presignDocument(userId: string, fileName: string) {
    return this.kycRepo.createPresignedUpload(userId, fileName);
  }

  async submit(userId: string, dto: SubmitKycDto) {
    const existing = await this.kycRepo.getProfile(userId);
    if (existing?.review_status === 'verified') {
      throw new AppException(ErrorCode.INVALID_STATE_TRANSITION, 'KYC is already verified.');
    }

    this.assertAdult(dto.dob);
    if (dto.document_type !== 'passport' && !dto.document_back_path) {
      throw new AppException(
        ErrorCode.VALIDATION_ERROR,
        'document_back_path is required for this document.',
      );
    }
    for (const path of [dto.document_front_path, dto.document_back_path].filter(
      Boolean,
    ) as string[]) {
      // Only the user's own uploads (presign puts them under `<userId>/`)
      if (!path.startsWith(`${userId}/`) || path.includes('..')) {
        throw new AppException(ErrorCode.FORBIDDEN, 'Invalid document path.');
      }
      if (!(await this.kycRepo.documentExists(path))) {
        throw new AppException(ErrorCode.VALIDATION_ERROR, `Document not uploaded: ${path}`);
      }
    }

    const profile = await this.kycRepo.upsertProfile(userId, {
      ...this.payoutPatch(dto),
      full_name: dto.full_name.trim(),
      dob: dto.dob,
      document_type: dto.document_type,
      document_number_encrypted: this.crypto.encrypt(dto.document_number.trim()),
      document_front_path: dto.document_front_path,
      document_back_path: dto.document_back_path ?? null,
      review_status: 'pending',
      submitted_at: new Date().toISOString(),
      reject_reason: null,
      verified_at: null,
      verified_by: null,
    });
    return this.present(profile);
  }

  private assertAdult(dob: string) {
    const birth = new Date(`${dob}T00:00:00Z`);
    const cutoff = new Date();
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - KYC_MIN_AGE_YEARS);
    if (Number.isNaN(birth.getTime()) || birth > cutoff) {
      throw new AppException(
        ErrorCode.VALIDATION_ERROR,
        `You must be at least ${KYC_MIN_AGE_YEARS} years old.`,
      );
    }
  }

  // ── Admin ───────────────────────────────────────────────────────────────────
  /** Full review view: decrypted document number, short-lived signed document URLs. */
  async getForAdmin(userId: string) {
    const p = await this.kycRepo.getProfile(userId);
    if (!p) throw new AppException(ErrorCode.NOT_FOUND, 'KYC profile not found.');
    const [front, back] = await Promise.all([
      this.kycRepo.signedDocumentUrl(p.document_front_path),
      this.kycRepo.signedDocumentUrl(p.document_back_path),
    ]);
    return {
      ...this.present(p),
      user_id: p.user_id,
      phone: p.phone,
      payout_accounts: {
        esewa: p.wallet_esewa_id,
        khalti: p.wallet_khalti_id,
        bank: p.bank_account_number_encrypted
          ? {
              bank_name: p.bank_name,
              account_name: p.bank_account_name,
              last4: p.bank_account_last4,
            }
          : null,
        paypal: p.paypal_email,
        upi: p.upi_id,
      },
      identity: {
        full_name: p.full_name,
        dob: p.dob,
        document_type: p.document_type,
        document_number: p.document_number_encrypted
          ? this.crypto.decrypt(p.document_number_encrypted)
          : null,
        document_front_url: front,
        document_back_url: back,
        submitted_at: p.submitted_at,
        verified_at: p.verified_at,
        verified_by: p.verified_by,
        reject_reason: p.reject_reason,
      },
      signed_url_expires_in: 300,
    };
  }

  review(actorId: string, userId: string, approved: boolean, reason?: string) {
    return this.kycRepo.review({ userId, actorId, approve: approved, reason });
  }

  listQueue(
    pageMeta: { limit?: number; skip?: number },
    status: 'pending' | 'verified' | 'rejected' = 'pending',
  ) {
    return this.kycRepo.listQueue(
      { limit: pageMeta.limit ?? 20, skip: pageMeta.skip ?? 0 },
      status,
    );
  }
}
