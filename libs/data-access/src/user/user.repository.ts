import { getPublicAppConfig } from '../config/app-config.cache';
import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export interface UserProfileRecord {
  id: string;
  email: string;
  full_name: string | null;
  phone: string | null;
  phone_verified: boolean;
  email_verified: boolean;
  auth_provider: 'email' | 'google';
  auth_provider_id: string | null;
  password_hash: string | null;
  profile_image: string | null;
  locale: 'en' | 'ne';
  /** Drives what the app shows and which payout methods are offered. */
  payout_currency: 'NPR' | 'USD' | 'INR';
  role: string;
  status: string;
  referral_code: string;
  referred_by: string | null;
  kyc_status: string;
  fraud_score: number;
  invalid_login_count: number;
  locked_until: string | null;
  last_logged_in_at: string | null;
  deletion_requested_at: string | null;
  is_deleted: boolean;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export type SafeUserProfileRecord = Omit<UserProfileRecord, 'password_hash'>;

@Injectable()
export class UsersRepository extends BaseRepo<UserProfileRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'users', { softDelete: true, primaryKey: 'id' });
  }

  static sanitizeUser(user: UserProfileRecord): SafeUserProfileRecord {
    const { password_hash: _omitted, ...safe } = user;
    return safe;
  }

  async getAllUsers(
    pageMeta: paginationOptions,
    filter: Record<string, unknown> = {},
  ): Promise<PaginatedResult<UserProfileRecord>> {
    return this.findWithPaginate(filter, pageMeta, '*, wallets(*)', ['email', 'full_name']);
  }

  async findByEmail(email: string, select = '*'): Promise<UserProfileRecord | null> {
    return this.findOne({ email: email.toLowerCase().trim() }, select);
  }

  async findByProvider(
    authProvider: 'email' | 'google',
    authProviderId: string,
  ): Promise<UserProfileRecord | null> {
    return this.findOne({
      auth_provider: authProvider,
      auth_provider_id: authProviderId,
    });
  }

  async ensureUserAndWallet(params: {
    userId?: string;
    email: string;
    fullName?: string | null;
    referralCode?: string;
    authProvider?: 'email' | 'google';
    authProviderId?: string | null;
    passwordHash?: string | null;
    emailVerified?: boolean;
    profileImage?: string | null;
  }): Promise<{ user: UserProfileRecord; wallet: any }> {
    return this.callRpc('rpc_ensure_user_and_wallet', {
      p_user_id: params.userId ?? null,
      p_email: params.email,
      p_full_name: params.fullName ?? null,
      p_referred_by_code: params.referralCode ?? null,
      p_auth_provider: params.authProvider ?? 'email',
      p_auth_provider_id: params.authProviderId ?? null,
      p_password_hash: params.passwordHash ?? null,
      p_email_verified: params.emailVerified ?? false,
      p_profile_image: params.profileImage ?? null,
    });
  }

  async findUserOrThrow(userId: string): Promise<SafeUserProfileRecord> {
    const user = await this.findById(userId);
    if (!user) {
      throw new AppException(ErrorCode.NOT_FOUND, 'User profile not found.');
    }
    return UsersRepository.sanitizeUser(user);
  }

  async updateProfile(
    userId: string,
    updates: Partial<
      Pick<
        UserProfileRecord,
        | 'full_name'
        | 'phone'
        | 'locale'
        | 'payout_currency'
        | 'profile_image'
        | 'deletion_requested_at'
        | 'status'
      >
    >,
  ): Promise<SafeUserProfileRecord> {
    const updated = await this.updateById(userId, {
      ...updates,
      updated_at: new Date().toISOString(),
    });
    if (!updated) {
      throw new AppException(ErrorCode.NOT_FOUND, 'User profile not found.');
    }
    return UsersRepository.sanitizeUser(updated);
  }

  async updateAuthFields(
    userId: string,
    updates: Partial<
      Pick<
        UserProfileRecord,
        | 'email_verified'
        | 'password_hash'
        | 'auth_provider'
        | 'auth_provider_id'
        | 'profile_image'
        | 'full_name'
        | 'invalid_login_count'
        | 'locked_until'
        | 'last_logged_in_at'
      >
    >,
  ): Promise<UserProfileRecord | null> {
    return this.updateById(userId, {
      ...updates,
      updated_at: new Date().toISOString(),
    });
  }

  async registerDevice(params: {
    userId: string;
    deviceIdHash: string;
    platform: 'android' | 'ios' | 'web';
    deviceModel?: string;
    appVersion?: string;
    ip?: string;
  }): Promise<{ device: any; multiAccountDetected: boolean }> {
    const { count } = await this.supabase.admin
      .from('user_devices')
      .select('id', { count: 'exact', head: true })
      .eq('device_id_hash', params.deviceIdHash)
      .neq('user_id', params.userId);

    const multiAccountDetected = (count ?? 0) > 0;

    const { data, error } = await this.supabase.admin
      .from('user_devices')
      .upsert(
        {
          user_id: params.userId,
          device_id_hash: params.deviceIdHash,
          platform: params.platform,
          device_model: params.deviceModel ?? null,
          app_version: params.appVersion ?? null,
          last_ip: params.ip ?? null,
          is_flagged: multiAccountDetected,
          last_seen_at: new Date().toISOString(),
        },
        { onConflict: 'user_id,device_id_hash' },
      )
      .select('*')
      .single();

    if (error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, error.message);
    }

    if (multiAccountDetected) {
      const user = await this.findUserOrThrow(params.userId);
      await this.updateById(params.userId, {
        fraud_score: Math.min(100, (user.fraud_score || 0) + 25),
      });
    }

    return { device: data, multiAccountDetected };
  }

  /** Allowlisted, cached (5 min) client config — never the full app_config table. */
  getPublicConfig(): Promise<Record<string, unknown>> {
    return getPublicAppConfig(this.supabase);
  }
}
