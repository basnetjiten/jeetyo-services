import { Injectable } from '@nestjs/common';
import { SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';

export interface OtpRequestRecord {
  id: string;
  email: string;
  verification_code: string;
  requested_for: string;
  device_id: string | null;
  ip_address: string | null;
  failed_attempts: number;
  expires_by: number;
  expires_at: string;
  created_at: string;
}

@Injectable()
export class OtpRequestRepository extends BaseRepo<OtpRequestRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'otp_requests', { softDelete: false, primaryKey: 'id' });
  }

  /** Replaces any previous pending OTP for this email & purpose and creates a fresh code row. */
  async createOtpRequest(params: {
    email: string;
    verificationCode: string;
    requestedFor: string;
    expiresInMs: number;
    deviceId?: string | null;
    ipAddress?: string | null;
  }): Promise<OtpRequestRecord> {
    const normalizedEmail = params.email.toLowerCase().trim();
    await this.deleteMany({
      email: normalizedEmail,
      requested_for: params.requestedFor,
    });

    const expiresBy = Math.floor((Date.now() + params.expiresInMs) / 1000);
    const expiresAt = new Date(Date.now() + params.expiresInMs).toISOString();
    const ip = params.ipAddress && params.ipAddress !== 'unknown' ? params.ipAddress : null;

    return this.create({
      email: normalizedEmail,
      verification_code: params.verificationCode,
      requested_for: params.requestedFor,
      device_id: params.deviceId ?? null,
      ip_address: ip,
      failed_attempts: 0,
      expires_by: expiresBy,
      expires_at: expiresAt,
    });
  }

  async findLatestForEmail(email: string, requestedFor: string): Promise<OtpRequestRecord | null> {
    const rows = await this.find(
      {
        email: email.toLowerCase().trim(),
        requested_for: requestedFor,
      },
      '*',
      { orderBy: 'created_at', order: 'desc', limit: 1 },
    );
    return rows[0] || null;
  }

  async incrementFailedAttempts(id: string, currentAttempts: number): Promise<void> {
    await this.updateById(id, { failed_attempts: currentAttempts + 1 });
  }

  async consumeByEmail(email: string, requestedFor: string): Promise<void> {
    await this.deleteMany({
      email: email.toLowerCase().trim(),
      requested_for: requestedFor,
    });
  }
}
