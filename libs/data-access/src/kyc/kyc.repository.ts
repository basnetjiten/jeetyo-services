import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { Order } from '../repository/pagination.enum';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export type KycLevel = 'none' | 'basic' | 'verified';
export type KycReviewStatus = 'not_submitted' | 'pending' | 'verified' | 'rejected';
export type KycDocumentType = 'citizenship' | 'passport' | 'driving_license';

/** Row of public.kyc_profiles. Encrypted/hash columns never leave the API unmasked. */
export interface KycProfileRecord {
  user_id: string;
  level: KycLevel;
  phone: string | null;
  phone_verified: boolean;
  wallet_esewa_id: string | null;
  wallet_esewa_hash: string | null;
  wallet_khalti_id: string | null;
  wallet_khalti_hash: string | null;
  bank_name: string | null;
  bank_account_name: string | null;
  bank_account_number_encrypted: string | null;
  bank_account_last4: string | null;
  bank_account_hash: string | null;
  paypal_email: string | null;
  paypal_email_hash: string | null;
  upi_id: string | null;
  upi_id_hash: string | null;
  full_name: string | null;
  dob: string | null;
  document_type: KycDocumentType | null;
  document_number_encrypted: string | null;
  document_front_path: string | null;
  document_back_path: string | null;
  review_status: KycReviewStatus;
  submitted_at: string | null;
  verified_at: string | null;
  verified_by: string | null;
  reject_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface PhoneVerificationRecord {
  id: string;
  user_id: string;
  phone: string;
  code_hash: string;
  attempts: number;
  expires_at: string;
  verified_at: string | null;
  created_at: string;
}

const SIGNED_URL_TTL_SECONDS = 300;

@Injectable()
export class KycRepository extends BaseRepo<KycProfileRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'kyc_profiles', { softDelete: false, primaryKey: 'user_id' });
  }

  getProfile(userId: string): Promise<KycProfileRecord | null> {
    return this.findOne({ user_id: userId });
  }

  /** Insert-or-update; level + users mirror are maintained by DB triggers. */
  async upsertProfile(userId: string, patch: Partial<KycProfileRecord>): Promise<KycProfileRecord> {
    const { data, error } = await this.table()
      .upsert({ ...patch, user_id: userId }, { onConflict: 'user_id' })
      .select('*')
      .single();
    if (error) {
      // uq_kyc_profiles_verified_phone
      if (error.code === '23505') throw new AppException(ErrorCode.PHONE_IN_USE);
      throw mapSupabaseError(error);
    }
    return data as KycProfileRecord;
  }

  /** Another account already holds this phone as verified. */
  async isPhoneVerifiedElsewhere(userId: string, phone: string): Promise<boolean> {
    const n = await this.total({ phone, phone_verified: true, user_id: { $ne: userId } });
    return n > 0;
  }

  // ── Phone OTP ───────────────────────────────────────────────────────────────
  async countRecentOtps(userId: string, sinceIso: string): Promise<number> {
    const { count, error } = await this.supabase.admin
      .from('phone_verifications')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .gte('created_at', sinceIso);
    if (error) throw mapSupabaseError(error);
    return count ?? 0;
  }

  async createOtp(row: {
    id: string;
    userId: string;
    phone: string;
    codeHash: string;
    expiresAt: string;
  }): Promise<PhoneVerificationRecord> {
    const { data, error } = await this.supabase.admin
      .from('phone_verifications')
      .insert({
        id: row.id,
        user_id: row.userId,
        phone: row.phone,
        code_hash: row.codeHash,
        expires_at: row.expiresAt,
      })
      .select('*')
      .single();
    if (error) throw mapSupabaseError(error);
    return data as PhoneVerificationRecord;
  }

  async latestOpenOtp(userId: string, phone: string): Promise<PhoneVerificationRecord | null> {
    const { data, error } = await this.supabase.admin
      .from('phone_verifications')
      .select('*')
      .eq('user_id', userId)
      .eq('phone', phone)
      .is('verified_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw mapSupabaseError(error);
    return (data as PhoneVerificationRecord) ?? null;
  }

  async updateOtp(id: string, patch: Partial<PhoneVerificationRecord>): Promise<void> {
    const { error } = await this.supabase.admin
      .from('phone_verifications')
      .update(patch)
      .eq('id', id);
    if (error) throw mapSupabaseError(error);
  }

  // ── Documents (private bucket, signed URLs only) ────────────────────────────
  async createPresignedUpload(userId: string, fileName: string) {
    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const objectPath = `${userId}/${Date.now()}-${safeName}`;
    const { data, error } = await this.supabase.admin.storage
      .from(this.supabase.kycBucket)
      .createSignedUploadUrl(objectPath);
    if (error || !data) {
      throw new AppException(
        ErrorCode.INTERNAL_ERROR,
        error?.message || 'Unable to presign upload.',
      );
    }
    return {
      upload_url: data.signedUrl,
      token: data.token,
      path: objectPath,
      bucket: this.supabase.kycBucket,
    };
  }

  async documentExists(path: string): Promise<boolean> {
    const slash = path.lastIndexOf('/');
    const { data, error } = await this.supabase.admin.storage
      .from(this.supabase.kycBucket)
      .list(path.slice(0, slash), { search: path.slice(slash + 1), limit: 1 });
    return !error && (data || []).some((o) => o.name === path.slice(slash + 1));
  }

  async signedDocumentUrl(path: string | null): Promise<string | null> {
    if (!path) return null;
    const { data, error } = await this.supabase.admin.storage
      .from(this.supabase.kycBucket)
      .createSignedUrl(path, SIGNED_URL_TTL_SECONDS);
    return error || !data ? null : data.signedUrl;
  }

  // ── Admin ───────────────────────────────────────────────────────────────────
  listQueue(
    pageMeta: paginationOptions,
    status: KycReviewStatus = 'pending',
  ): Promise<PaginatedResult<KycProfileRecord>> {
    return this.findWithPaginate(
      { review_status: status },
      {
        ...pageMeta,
        orderBy: pageMeta.orderBy || 'submitted_at',
        order: pageMeta.order || Order.ASC,
      },
      'user_id, level, full_name, document_type, review_status, submitted_at, verified_at, reject_reason, users!kyc_profiles_user_id_fkey(email, full_name, status, fraud_score)',
      ['full_name'],
    );
  }

  review(params: { userId: string; actorId: string; approve: boolean; reason?: string }) {
    return this.callRpc<{
      user_id: string;
      level: KycLevel;
      review_status: KycReviewStatus;
      verified_at: string | null;
      reject_reason: string | null;
    }>('rpc_kyc_review', {
      p_user_id: params.userId,
      p_actor_id: params.actorId,
      p_approve: params.approve,
      p_reason: params.reason ?? null,
    });
  }
}
