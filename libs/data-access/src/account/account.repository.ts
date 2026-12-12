import { Injectable, Logger } from '@nestjs/common';
import { SupabaseService } from '@app/supabase';
import { mapSupabaseError } from '@app/supabase';

export interface DeletionResult {
  user_id: string;
  deleted: boolean;
  replayed: boolean;
  balance_forfeited?: number;
  kyc_document_paths: string[];
  storage_objects_removed?: number;
}

/**
 * Account deletion (7-day grace) + data export. Shared by the API (user confirm, admin force)
 * and apps/cron (automatic execution after the grace period).
 * SQL anonymizes the user and removes personal rows; this layer also deletes KYC files from
 * Storage and disables the Supabase Auth identity. ledger_entries are kept (tax).
 */
@Injectable()
export class AccountRepository {
  private readonly logger = new Logger(AccountRepository.name);

  constructor(private readonly supabase: SupabaseService) {}

  private async rpc<T>(fn: string, params: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.supabase.admin.rpc(fn, params);
    if (error) throw mapSupabaseError(error);
    return data as T;
  }

  requestDeletion(userId: string) {
    return this.rpc<{
      status: string;
      requested_at: string;
      scheduled_for: string;
      grace_days: number;
    }>('rpc_account_delete_request', { p_user_id: userId });
  }

  cancelDeletion(userId: string) {
    return this.rpc<{ status: string }>('rpc_account_delete_cancel', { p_user_id: userId });
  }

  exportData(userId: string) {
    return this.rpc<Record<string, unknown>>('rpc_user_data_export', { p_user_id: userId });
  }

  dueForDeletion(limit = 100): Promise<string[]> {
    return this.rpc<string[]>('rpc_account_deletions_due', { p_limit: limit });
  }

  /** Executes deletion (SQL first — it is the source of truth — then files + auth identity). */
  async executeDeletion(userId: string, actorId: string, force = false): Promise<DeletionResult> {
    const result = await this.rpc<DeletionResult>('rpc_account_delete_execute', {
      p_user_id: userId,
      p_actor_id: actorId,
      p_force: force,
    });
    if (result.replayed) return result;
    result.storage_objects_removed = await this.removeKycFiles(
      userId,
      result.kyc_document_paths || [],
    );
    await this.disableAuthIdentity(userId);
    return result;
  }

  /** Deletes every object under `<userId>/` in the private KYC bucket (plus any listed paths). */
  private async removeKycFiles(userId: string, paths: string[]): Promise<number> {
    const bucket = this.supabase.admin.storage.from(this.supabase.kycBucket);
    const targets = new Set(paths);
    try {
      const { data } = await bucket.list(userId, { limit: 1000 });
      for (const o of data || []) targets.add(`${userId}/${o.name}`);
      if (targets.size === 0) return 0;
      const { error } = await bucket.remove([...targets]);
      if (error) throw error;
      return targets.size;
    } catch (err: any) {
      // Data rows are already gone; log loudly so ops can remove the files manually.
      this.logger.error(`KYC file cleanup failed for ${userId}: ${err?.message || err}`);
      return 0;
    }
  }

  private async disableAuthIdentity(userId: string): Promise<void> {
    try {
      await this.supabase.admin.auth.admin.updateUserById(userId, {
        email: `deleted+${userId}@deleted.jeetyo.invalid`,
        phone: undefined,
        user_metadata: {},
        ban_duration: '876000h',
      });
    } catch (err: any) {
      // Users created by the API's own auth may have no Supabase Auth identity.
      this.logger.warn(`Auth identity not updated for ${userId}: ${err?.message || err}`);
    }
  }
}
