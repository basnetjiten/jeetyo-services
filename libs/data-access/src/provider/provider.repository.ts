import { Injectable, Logger } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { mapSupabaseError, SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';
import { Order } from '../repository/pagination.enum';
import { PaginatedResult, paginationOptions } from '../repository/pagination.type';

export interface ProviderRecord {
  id: string;
  code: string;
  name: string;
  type: string;
  secret_key: string | null;
  ip_allowlist: string[] | null;
  is_enabled: boolean;
  config: Record<string, unknown>;
  is_deleted: boolean;
  deleted_at: string | null;
  created_at: string;
}

/** Raw-payload keys providers commonly use to echo back our click_id (see tracking templates). */
const CLICK_ID_KEYS = ['click_id', 'cid', 'clk', 'click', 'subid', 'sub_id'];

export function extractClickId(
  rawPayload: Record<string, unknown> | undefined,
): string | undefined {
  for (const key of CLICK_ID_KEYS) {
    const value = rawPayload?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** Map provider type to mission_type_enum for progress tracking */
function mapProviderTypeToMissionType(providerType: string): string | null {
  switch (providerType) {
    case 'survey':
      return 'complete_survey';
    case 'offerwall':
      return 'complete_offer';
    case 'video':
    case 'ads':
      return 'watch_video';
    default:
      return null;
  }
}

export interface OfferRecord {
  id: string;
  provider_id: string;
  external_offer_id: string;
  title: string;
  description: string | null;
  reward_coins: number;
  payout_coins: number;
  payout_usd: number | null;
  type: 'cpi' | 'cpe' | 'cpl' | 'cpa' | 'survey' | 'video';
  geo_targeting: string[];
  device_targeting: string[] | null;
  click_url_template: string;
  icon_url: string | null;
  categories: string[];
  sort_order: number;
  is_active: boolean;
  is_deleted: boolean;
  deleted_at: string | null;
  created_at: string;
  providers?: { code: string; name: string; is_enabled: boolean };
}

export interface OfferClickRecord {
  id: string;
  user_id: string;
  offer_id: string | null;
  provider_code: string;
  click_id: string;
  status: 'clicked' | 'converted' | 'rejected' | 'reversed';
  tracking_url: string | null;
  ip: string | null;
  user_agent: string | null;
  converted_at: string | null;
  postback_event_id: string | null;
  created_at: string;
}

export interface ProviderStatsDailyRecord {
  provider_id: string;
  date: string;
  impressions: number;
  clicks: number;
  conversions: number;
  revenue_usd: number;
  coins_paid: number;
  margin_usd: number;
  created_at: string;
  updated_at: string;
}

@Injectable()
export class OffersRepository extends BaseRepo<OfferRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'offers', { softDelete: true, primaryKey: 'id' });
  }
}

@Injectable()
export class ProvidersRepository extends BaseRepo<ProviderRecord> {
  private readonly logger = new Logger(ProvidersRepository.name);

  constructor(
    supabase: SupabaseService,
    private readonly offersRepo: OffersRepository,
  ) {
    super(supabase, 'providers', { softDelete: true, primaryKey: 'id' });
  }

  async listEnabledProviders() {
    return this.find({ is_enabled: true }, 'id, code, name, type, is_enabled, config', {
      orderBy: 'name',
      order: Order.ASC,
    });
  }

  /** Provider row with its signing secret resolved from Supabase Vault (never stored in the table). */
  async getProviderWithSecrets(code: string) {
    const provider = await this.findOne({ code: code.toLowerCase() });
    if (!provider) return null;
    const { data, error } = await this.supabase.admin.rpc('get_provider_secret', {
      p_code: provider.code,
    });
    if (error) throw mapSupabaseError(error);
    return { ...provider, secret_key: (data as string | null) ?? provider.secret_key ?? null };
  }

  async listOffers(
    pageMeta: paginationOptions,
    filters: { provider?: string; country?: string; type?: string },
  ): Promise<PaginatedResult<OfferRecord>> {
    const limit = Math.min(Math.max(Number(pageMeta.limit) || 20, 1), 100);
    const skip = Math.max(Number(pageMeta.skip) || 0, 0);

    let query = this.supabase.admin
      .from('offers')
      .select('*, providers!inner(code, name, is_enabled)', { count: 'exact' })
      .eq('is_deleted', false)
      .is('deleted_at', null)
      .eq('is_active', true)
      .eq('providers.is_enabled', true);

    if (filters.provider) {
      query = query.eq('providers.code', filters.provider.toLowerCase());
    }
    if (filters.country) {
      query = query.contains('geo_targeting', [filters.country.toUpperCase()]);
    }
    if (filters.type) {
      query = query.eq('type', filters.type);
    }
    if (pageMeta.searchText?.trim()) {
      const q = pageMeta.searchText.trim().replace(/[%_,]/g, '');
      if (q) query = query.or(`title.ilike.%${q}%,description.ilike.%${q}%`);
    }

    // Sort by sort_order, then payout_coins DESC
    query = query
      .order('sort_order', { ascending: true })
      .order('payout_coins', { ascending: false })
      .range(skip, skip + limit - 1);

    const { data, count, error } = await query;
    if (error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, error.message);
    }

    const total = count ?? 0;
    return {
      data: (data || []) as OfferRecord[],
      pagination: {
        total,
        hasNextPage: total > skip + limit,
      },
    };
  }

  async getOfferById(offerId: string): Promise<OfferRecord> {
    const { data, error } = await this.supabase.admin
      .from('offers')
      .select('*, providers!inner(code, is_enabled)')
      .eq('id', offerId)
      .eq('is_deleted', false)
      .eq('is_active', true)
      .maybeSingle();

    if (error || !data) {
      throw new AppException(ErrorCode.OFFER_UNAVAILABLE);
    }
    if (!data.providers?.is_enabled) {
      throw new AppException(ErrorCode.PROVIDER_DISABLED);
    }
    return data as OfferRecord;
  }

  async recordClick(params: {
    userId: string;
    offerId: string;
    providerCode: string;
    ip?: string;
    userAgent?: string;
  }): Promise<OfferClickRecord> {
    const clickId = crypto.randomUUID();

    // Get offer to build tracking URL
    const { data: offer, error: offerError } = await this.supabase.admin
      .from('offers')
      .select('click_url_template, provider_id')
      .eq('id', params.offerId)
      .single();

    if (offerError || !offer) {
      throw new AppException(ErrorCode.OFFER_UNAVAILABLE);
    }

    // Build tracking URL with placeholders
    const trackingUrl = String(offer.click_url_template || '')
      .replace(/\{\{user_id\}\}/g, encodeURIComponent(params.userId))
      .replace(/\{\{click_id\}\}/g, encodeURIComponent(clickId))
      .replace(/\{\{gaid\}\}/g, '{gaid}'); // Keep {gaid} as placeholder for mobile to replace

    const { data, error } = await this.supabase.admin
      .from('offer_clicks')
      .insert({
        user_id: params.userId,
        offer_id: params.offerId,
        provider_code: params.providerCode,
        click_id: clickId,
        status: 'clicked',
        tracking_url: trackingUrl,
        ip: params.ip ?? null,
        user_agent: params.userAgent ?? null,
      })
      .select('*')
      .single();

    if (error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, error.message);
    }

    // Increment provider click stats
    await this.callRpc<void>('rpc_increment_provider_click', {
      p_provider_id: offer.provider_id,
      p_click_count: 1,
    }).catch(() => {
      // Silently ignore stats errors
    });

    return data as OfferClickRecord;
  }

  async getClickByClickId(clickId: string): Promise<OfferClickRecord | null> {
    const { data, error } = await this.supabase.admin
      .from('offer_clicks')
      .select('*')
      .eq('click_id', clickId)
      .maybeSingle();

    if (error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, error.message);
    }
    return data as OfferClickRecord | null;
  }

  async linkPostbackToClick(params: {
    userId: string;
    providerCode: string;
    offerId?: string;
    clickId?: string;
    postbackEventId: string;
    payoutCoins: number;
    payoutUsd?: number;
  }): Promise<{
    linked: boolean;
    reason?: string;
    click_id?: string;
    revenue_usd?: number;
    margin_usd?: number;
  }> {
    const result = await this.callRpc<any>('rpc_link_postback_to_click', {
      p_user_id: params.userId,
      p_provider_code: params.providerCode,
      p_offer_id: params.offerId ?? null,
      p_postback_event_id: params.postbackEventId,
      p_payout_coins: params.payoutCoins,
      p_payout_usd: params.payoutUsd ?? null,
      p_click_id: params.clickId ?? null,
    });
    return result;
  }

  async getProviderStats(providerId: string, days = 30): Promise<ProviderStatsDailyRecord[]> {
    const { data, error } = await this.supabase.admin
      .from('provider_stats_daily')
      .select('*')
      .eq('provider_id', providerId)
      .gte('date', new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().split('T')[0])
      .order('date', { ascending: false });

    if (error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, error.message);
    }
    return (data || []) as ProviderStatsDailyRecord[];
  }

  async getProviderWithStats(providerId: string): Promise<
    | (ProviderRecord & {
        stats: { offers_count: number; clicks_today: number; conversions_today: number };
      })
    | null
  > {
    const today = new Date().toISOString().split('T')[0];

    const [provider, offersCount, todayStats] = await Promise.all([
      this.findOne({ id: providerId }),
      this.supabase.admin
        .from('offers')
        .select('id', { count: 'exact', head: true })
        .eq('provider_id', providerId)
        .eq('is_deleted', false)
        .eq('is_active', true),
      this.supabase.admin
        .from('provider_stats_daily')
        .select('clicks, conversions')
        .eq('provider_id', providerId)
        .eq('date', today)
        .maybeSingle(),
    ]);

    if (!provider) return null;

    return {
      ...provider,
      stats: {
        offers_count: offersCount.count ?? 0,
        clicks_today: todayStats.data?.clicks ?? 0,
        conversions_today: todayStats.data?.conversions ?? 0,
      },
    };
  }

  async processPostback(params: {
    providerCode: string;
    providerTxId: string;
    userId: string;
    offerId?: string;
    payoutCoins: number;
    rawPayload: Record<string, unknown>;
    signatureValid: boolean;
  }) {
    // First process the postback (credits wallet, records ledger)
    const result = await this.callRpc<any>('rpc_process_postback', {
      p_provider_code: params.providerCode,
      p_provider_tx_id: params.providerTxId,
      p_user_id: params.userId,
      p_offer_id: params.offerId ?? null,
      p_payout_coins: params.payoutCoins,
      p_raw_payload: params.rawPayload,
      p_signature_valid: params.signatureValid,
    });

    // Link postback to offer_clicks and update provider_stats_daily.
    // Failure must not fail the (already credited) postback, but is logged.
    const clickId = extractClickId(params.rawPayload);
    if ((params.offerId || clickId) && !result?.duplicate && result?.postback_event?.id) {
      try {
        const link = await this.linkPostbackToClick({
          userId: params.userId,
          providerCode: params.providerCode,
          offerId: params.offerId,
          clickId,
          postbackEventId: result.postback_event.id,
          payoutCoins: params.payoutCoins,
        });
        if (!link?.linked) {
          this.logger.warn(
            `Postback ${params.providerCode}:${params.providerTxId} not linked to a click (${link?.reason ?? 'unknown'})`,
          );
        }
      } catch (err: any) {
        this.logger.error(
          `Postback ${params.providerCode}:${params.providerTxId} click link failed: ${err?.message || err}`,
        );
      }
    }

    // Then update mission progress based on provider type
    const provider = await this.getProviderWithSecrets(params.providerCode);
    if (provider) {
      const missionType = mapProviderTypeToMissionType(provider.type);
      if (missionType) {
        // Fire and forget - don't await to avoid slowing down postback response
        this.callRpc<any>('rpc_update_mission_progress', {
          p_user_id: params.userId,
          p_mission_type: missionType,
          p_increment: 1,
        }).catch((err: any) => {
          this.logger.warn(`Mission progress update failed after postback: ${err?.message || err}`);
        });
      }
    }

    return result;
  }

  // Admin methods
  async createProvider(params: {
    code: string;
    name: string;
    type: 'offerwall' | 'survey' | 'video' | 'ads';
    secret_key?: string;
    ip_allowlist?: string[];
    config?: Record<string, unknown>;
  }): Promise<ProviderRecord> {
    const { data, error } = await this.supabase.admin
      .from('providers')
      .insert({
        code: params.code.toLowerCase(),
        name: params.name,
        type: params.type,
        secret_key: params.secret_key ?? null,
        ip_allowlist: params.ip_allowlist ?? null,
        config: params.config ?? {},
        is_enabled: false, // Default to disabled for safety
      })
      .select('*')
      .single();

    if (error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, error.message);
    }
    return data as ProviderRecord;
  }

  async updateProvider(
    providerId: string,
    params: {
      name?: string;
      is_enabled?: boolean;
      secret_key?: string;
      ip_allowlist?: string[];
      config?: Record<string, unknown>;
    },
  ): Promise<ProviderRecord> {
    const updates: Record<string, unknown> = {};
    if (params.name !== undefined) updates.name = params.name;
    if (params.is_enabled !== undefined) updates.is_enabled = params.is_enabled;
    if (params.secret_key !== undefined) updates.secret_key = params.secret_key;
    if (params.ip_allowlist !== undefined) updates.ip_allowlist = params.ip_allowlist;
    if (params.config !== undefined) updates.config = params.config;

    const { data, error } = await this.supabase.admin
      .from('providers')
      .update(updates)
      .eq('id', providerId)
      .select('*')
      .single();

    if (error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, error.message);
    }
    return data as ProviderRecord;
  }

  async listProvidersAdmin(): Promise<
    (ProviderRecord & {
      stats: { offers_count: number; clicks_today: number; conversions_today: number };
    })[]
  > {
    const today = new Date().toISOString().split('T')[0];

    const { data: providers, error } = await this.supabase.admin
      .from('providers')
      .select('*')
      .eq('is_deleted', false)
      .order('name', { ascending: true });

    if (error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, error.message);
    }

    if (!providers || providers.length === 0) return [];

    const providerIds = providers.map((p) => p.id);

    const [offersCounts, todayStats] = await Promise.all([
      this.supabase.admin
        .from('offers')
        .select('provider_id, id', { count: 'exact' })
        .in('provider_id', providerIds)
        .eq('is_deleted', false)
        .eq('is_active', true),
      this.supabase.admin
        .from('provider_stats_daily')
        .select('provider_id, clicks, conversions')
        .in('provider_id', providerIds)
        .eq('date', today),
    ]);

    const offersByProvider = new Map<string, number>();
    offersCounts.data?.forEach((o) => {
      offersByProvider.set(o.provider_id, (offersByProvider.get(o.provider_id) || 0) + 1);
    });

    const statsByProvider = new Map<string, { clicks: number; conversions: number }>();
    todayStats.data?.forEach((s) => {
      statsByProvider.set(s.provider_id, { clicks: s.clicks, conversions: s.conversions });
    });

    return providers.map((p) => ({
      ...p,
      stats: {
        offers_count: offersByProvider.get(p.id) || 0,
        clicks_today: statsByProvider.get(p.id)?.clicks || 0,
        conversions_today: statsByProvider.get(p.id)?.conversions || 0,
      },
    }));
  }
}
