import { createHash, randomBytes } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { FieldCryptoService } from '@app/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { KycService, normalizeNepalPhone } from './kyc.service';

const keys = {
  KYC_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  KYC_HASH_KEY: randomBytes(32).toString('base64'),
};
const cfg = (values: Record<string, string | undefined>) =>
  ({ get: (k: string) => values[k] }) as unknown as ConfigService;

describe('normalizeNepalPhone', () => {
  it.each([
    ['9812345678', '9812345678'],
    ['+977-9812345678', '9812345678'],
    ['977 981 234 5678', '9812345678'],
  ])('%s → %s', (input, out) => expect(normalizeNepalPhone(input)).toBe(out));
});

describe('KycService', () => {
  const repo = {
    getProfile: jest.fn(),
    upsertProfile: jest.fn(async (_id: string, patch: any) => ({
      user_id: 'u-1',
      level: 'none',
      ...patch,
    })),
    isPhoneVerifiedElsewhere: jest.fn(),
    countRecentOtps: jest.fn(),
    createOtp: jest.fn(),
    latestOpenOtp: jest.fn(),
    updateOtp: jest.fn(),
    documentExists: jest.fn(),
    signedDocumentUrl: jest.fn(),
  };
  const sms = { name: 'stub', isStub: true, send: jest.fn() };
  const crypto = new FieldCryptoService(cfg(keys));
  const make = (appEnv = 'local') =>
    new KycService(repo as any, crypto, sms, cfg({ APP_ENV: appEnv }));

  beforeEach(() => jest.clearAllMocks());

  describe('phone OTP', () => {
    it('sends a 6-digit code, stores only its hash, echoes it in non-production stub mode', async () => {
      repo.isPhoneVerifiedElsewhere.mockResolvedValue(false);
      repo.countRecentOtps.mockResolvedValue(0);

      const res = await make().sendPhoneOtp('u-1', '+977-9812345678');
      expect(res.debug_code).toMatch(/^\d{6}$/);
      const row = repo.createOtp.mock.calls[0][0];
      expect(row.phone).toBe('9812345678');
      expect(row.codeHash).toBe(
        createHash('sha256').update(`${row.id}:${res.debug_code}`).digest('hex'),
      );
      expect(JSON.stringify(row)).not.toContain(`"${res.debug_code}"`);
      expect(sms.send).toHaveBeenCalledWith('9812345678', expect.stringContaining(res.debug_code!));
    });

    it('never echoes the code in production', async () => {
      repo.isPhoneVerifiedElsewhere.mockResolvedValue(false);
      repo.countRecentOtps.mockResolvedValue(0);
      const res = await make('production').sendPhoneOtp('u-1', '9812345678');
      expect(res).not.toHaveProperty('debug_code');
    });

    it('rate-limits sends and blocks phones verified on another account', async () => {
      repo.isPhoneVerifiedElsewhere.mockResolvedValueOnce(true);
      await expect(make().sendPhoneOtp('u-1', '9812345678')).rejects.toMatchObject({
        code: ErrorCode.PHONE_IN_USE,
      });

      repo.isPhoneVerifiedElsewhere.mockResolvedValue(false);
      repo.countRecentOtps.mockResolvedValue(3);
      await expect(make().sendPhoneOtp('u-1', '9812345678')).rejects.toMatchObject({
        code: ErrorCode.RATE_LIMITED,
      });
    });

    it('verifies a correct code and marks the phone verified', async () => {
      const id = 'otp-1';
      repo.latestOpenOtp.mockResolvedValue({
        id,
        attempts: 0,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        code_hash: createHash('sha256').update(`${id}:123456`).digest('hex'),
      });
      const res = await make().verifyPhoneOtp('u-1', '9812345678', '123456');
      expect(repo.upsertProfile).toHaveBeenCalledWith('u-1', {
        phone: '9812345678',
        phone_verified: true,
      });
      expect(res.phone_verified).toBe(true);
    });

    it('counts failed attempts, and rejects expired or exhausted codes', async () => {
      const otp = {
        id: 'otp-2',
        attempts: 1,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        code_hash: createHash('sha256').update('otp-2:111111').digest('hex'),
      };
      repo.latestOpenOtp.mockResolvedValueOnce(otp);
      await expect(make().verifyPhoneOtp('u-1', '9812345678', '999999')).rejects.toMatchObject({
        code: ErrorCode.OTP_INVALID,
      });
      expect(repo.updateOtp).toHaveBeenCalledWith('otp-2', { attempts: 2 });

      repo.latestOpenOtp.mockResolvedValueOnce({
        ...otp,
        expires_at: new Date(Date.now() - 1000).toISOString(),
      });
      await expect(make().verifyPhoneOtp('u-1', '9812345678', '111111')).rejects.toMatchObject({
        code: ErrorCode.OTP_EXPIRED,
      });

      repo.latestOpenOtp.mockResolvedValueOnce({ ...otp, attempts: 5 });
      await expect(make().verifyPhoneOtp('u-1', '9812345678', '111111')).rejects.toMatchObject({
        code: ErrorCode.OTP_INVALID,
      });
    });
  });

  describe('payout accounts', () => {
    it('encrypts the bank number, keeps last4 and a fingerprint, never the plaintext', async () => {
      await make().savePayoutAccounts('u-1', {
        bank: {
          bank_name: 'Nabil Bank',
          account_name: 'Ram Thapa',
          account_number: '01234567890123',
        },
        esewa_id: '+9779800000001',
      });
      const patch = repo.upsertProfile.mock.calls[0][1];
      expect(patch.bank_account_last4).toBe('0123');
      expect(patch.bank_account_number_encrypted).toMatch(/^v1:/);
      expect(crypto.decrypt(patch.bank_account_number_encrypted)).toBe('01234567890123');
      expect(JSON.stringify(patch)).not.toContain('01234567890123');
      expect(patch.wallet_esewa_id).toBe('9800000001');
      expect(patch.wallet_esewa_hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('stores PayPal email and UPI ID normalised, with fingerprints, and masks them', async () => {
      repo.upsertProfile.mockImplementation(async (_u: string, patch: any) => ({
        user_id: 'u-1',
        level: 'none',
        phone_verified: false,
        review_status: 'not_submitted',
        ...patch,
      }));
      const res: any = await make().savePayoutAccounts('u-1', {
        paypal_email: ' Ram.Thapa@Example.com ',
        upi_id: 'RamThapa@OKAXIS',
      });
      const patch = repo.upsertProfile.mock.calls[0][1];
      expect(patch.paypal_email).toBe('ram.thapa@example.com');
      expect(patch.paypal_email_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(patch.upi_id).toBe('ramthapa@okaxis');
      expect(patch.upi_id_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(res.payout_accounts.paypal).toEqual({ email_masked: 'ra****pa@example.com' });
      expect(res.payout_accounts.upi).toEqual({ id_masked: 'ra****pa@okaxis' });
      expect(res.requirements.payout_account_added).toBe(true);
    });

    it('requires at least one account', async () => {
      await expect(make().savePayoutAccounts('u-1', {})).rejects.toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
      });
    });
  });

  describe('submit', () => {
    const dto = {
      full_name: 'Ram Thapa',
      dob: '1995-01-01',
      document_type: 'citizenship' as const,
      document_number: '12-01-71-01234',
      document_front_path: 'u-1/front.jpg',
      document_back_path: 'u-1/back.jpg',
    };

    it('rejects paths outside the user folder (no referencing other users’ files)', async () => {
      repo.getProfile.mockResolvedValue(null);
      await expect(
        make().submit('u-1', { ...dto, document_front_path: 'u-2/front.jpg' }),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    });

    it('requires the back side for citizenship and an adult date of birth', async () => {
      repo.getProfile.mockResolvedValue(null);
      await expect(
        make().submit('u-1', { ...dto, document_back_path: undefined }),
      ).rejects.toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
      });
      await expect(
        make().submit('u-1', { ...dto, dob: new Date().toISOString().slice(0, 10) }),
      ).rejects.toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
      });
    });

    it('stores an encrypted document number and moves to pending review', async () => {
      repo.getProfile.mockResolvedValue(null);
      repo.documentExists.mockResolvedValue(true);
      await make().submit('u-1', dto);
      const patch = repo.upsertProfile.mock.calls[0][1];
      expect(patch.review_status).toBe('pending');
      expect(crypto.decrypt(patch.document_number_encrypted)).toBe('12-01-71-01234');
      expect(JSON.stringify(patch)).not.toContain('12-01-71-01234');
    });

    it('cannot resubmit once verified', async () => {
      repo.getProfile.mockResolvedValue({ review_status: 'verified' });
      await expect(make().submit('u-1', dto)).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE_TRANSITION,
      });
    });
  });
});
