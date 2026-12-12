import { Injectable } from '@nestjs/common';
import { mapSupabaseError, SupabaseService } from '@app/supabase';

export interface OpsAlert {
  key: string;
  value: number;
  threshold: number;
  triggered: boolean;
  detail?: Record<string, unknown>;
}

export interface DeadLetter {
  id: string;
  function_name: string;
  provider_code: string | null;
  method: string;
  path: string;
  query: string;
  body: string | null;
  headers: Record<string, string>;
  attempts: number;
  max_attempts: number;
}

@Injectable()
export class OpsRepository {
  constructor(private readonly supabase: SupabaseService) {}

  private async rpc<T>(fn: string, params: Record<string, unknown> = {}): Promise<T> {
    const { data, error } = await this.supabase.admin.rpc(fn, params);
    if (error) throw mapSupabaseError(error);
    return data as T;
  }

  alerts() {
    return this.rpc<OpsAlert[]>('rpc_ops_alerts');
  }

  purgeExpiredData() {
    return this.rpc<Record<string, number>>('rpc_purge_expired_data');
  }

  claimDeadLetters(limit = 20) {
    return this.rpc<DeadLetter[]>('rpc_dlq_claim_batch', { p_limit: limit, p_lease_seconds: 120 });
  }

  completeDeadLetter(id: string, success: boolean, response?: unknown, error?: string) {
    return this.rpc<{ status: string }>('rpc_dlq_complete', {
      p_id: id,
      p_success: success,
      p_response: response ?? null,
      p_error: error ?? null,
    });
  }

  async listDeadLetters(status?: string, limit = 50) {
    let q = this.supabase.admin
      .from('postback_dead_letters')
      .select(
        'id, function_name, provider_code, method, path, error, status, attempts, next_retry_at, created_at, resolved_at',
      )
      .order('created_at', { ascending: false })
      .limit(Math.min(Math.max(limit, 1), 200));
    if (status) q = q.eq('status', status);
    const { data, error } = await q;
    if (error) throw mapSupabaseError(error);
    return data || [];
  }
}
