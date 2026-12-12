import { mapSupabaseError, SupabaseService } from '@app/supabase';

/**
 * Process-local app_config cache (5 min TTL). app_config changes rarely and is read on hot
 * paths (public config, withdrawal options). With several API instances a change can take up
 * to the TTL to propagate; call invalidateAppConfig() after writing config in-process.
 * SQL RPCs read app_config directly and are never stale.
 */
export const APP_CONFIG_TTL_MS = 5 * 60 * 1000;

/** Keys safe to expose to unauthenticated clients (GET /v1/users/config). */
export const PUBLIC_CONFIG_KEYS = [
  'economy',
  'coin_rate',
  'legal',
  'spin_rules',
  'withdrawal_config',
] as const;

let cache: { at: number; rows: Map<string, unknown> } | null = null;
let inflight: Promise<Map<string, unknown>> | null = null;

async function loadAll(supabase: SupabaseService): Promise<Map<string, unknown>> {
  if (cache && Date.now() - cache.at < APP_CONFIG_TTL_MS) return cache.rows;
  // Single-flight: concurrent misses share one query.
  inflight ??= (async () => {
    try {
      const { data, error } = await supabase.admin.from('app_config').select('key, value');
      if (error) throw mapSupabaseError(error);
      const rows = new Map<string, unknown>((data || []).map((r: any) => [r.key, r.value]));
      cache = { at: Date.now(), rows };
      return rows;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

export async function getCachedAppConfig<T = Record<string, unknown>>(
  supabase: SupabaseService,
  key: string,
): Promise<T | null> {
  const rows = await loadAll(supabase);
  return (rows.get(key) as T) ?? null;
}

/** Display-safe subset for clients; internal keys (fraud/ops/store/referral internals) are never returned. */
export async function getPublicAppConfig(
  supabase: SupabaseService,
): Promise<Record<string, unknown>> {
  const rows = await loadAll(supabase);
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_CONFIG_KEYS) if (rows.has(k)) out[k] = rows.get(k);
  const referral = rows.get('referral_config') as Record<string, unknown> | undefined;
  if (referral) {
    out.referral = {
      referee_bonus_coins: referral.referee_bonus_coins,
      commission_pct: referral.commission_pct,
    };
  }
  return out;
}

export function invalidateAppConfig(): void {
  cache = null;
}
