import { Injectable } from '@nestjs/common';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';

export const AD_PERSONALIZATION_CHOICES = ['allowed', 'denied'] as const;
export type AdPersonalizationChoice = (typeof AD_PERSONALIZATION_CHOICES)[number];

export const TRACKING_CHOICES = ['allowed', 'denied', 'restricted', 'not_determined'] as const;
export type TrackingChoice = (typeof TRACKING_CHOICES)[number];

export const CONSENT_PLATFORMS = ['android', 'ios', 'other'] as const;
export type ConsentPlatform = (typeof CONSENT_PLATFORMS)[number];

export interface UserAdConsentRecord {
  user_id: string;
  ads_personalization: AdPersonalizationChoice;
  tracking: TrackingChoice;
  consent_version: number;
  platform: ConsentPlatform;
  app_version: string | null;
  decided_at: string;
  created_at: string;
  updated_at: string;
}

/**
 * `user_ad_consents`: the account's ads & tracking choice (migration
 * 20261213130000). Every save is also logged to `user_ad_consent_events`.
 */
@Injectable()
export class AdConsentsRepository extends BaseRepo<UserAdConsentRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'user_ad_consents', { softDelete: false, primaryKey: 'user_id' });
  }

  async findForUser(userId: string): Promise<UserAdConsentRecord | null> {
    const { data, error } = await this.supabase.admin
      .from(this.tableName)
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw mapSupabaseError(error);
    return (data as UserAdConsentRecord) ?? null;
  }

  save(params: {
    userId: string;
    adsPersonalization: AdPersonalizationChoice;
    tracking: TrackingChoice;
    consentVersion: number;
    platform: ConsentPlatform;
    appVersion: string | null;
  }): Promise<UserAdConsentRecord> {
    return this.callRpc<UserAdConsentRecord>('rpc_ad_consent_save', {
      p_user_id: params.userId,
      p_ads_personalization: params.adsPersonalization,
      p_tracking: params.tracking,
      p_consent_version: params.consentVersion,
      p_platform: params.platform,
      p_app_version: params.appVersion,
    });
  }
}
