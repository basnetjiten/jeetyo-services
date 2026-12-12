import { Injectable } from '@nestjs/common';
import { SupabaseService } from '@app/supabase';
import { BaseRepo } from '../repository/base.repo';

export type AuthType = 'email' | 'email_otp' | 'google';
export type TokenType = 'access_token' | 'refresh_token' | 'biometric_token';

export interface UserTokenRecord {
  id: string;
  user_id: string;
  jti: string;
  device_id: string | null;
  auth_type: AuthType;
  token_type: TokenType;
  token_grant: string;
  ip_address: string | null;
  expires_at: string;
  created_at: string;
}

@Injectable()
export class UserTokenRepository extends BaseRepo<UserTokenRecord> {
  constructor(supabase: SupabaseService) {
    super(supabase, 'user_tokens', { softDelete: false, primaryKey: 'id' });
  }

  /** Stores paired access and refresh JTIs so sessions can be revoked per device or user. */
  async createSessionTokens(params: {
    userId: string;
    jti: string;
    deviceId?: string | null;
    authType: AuthType;
    ipAddress?: string | null;
    accessTokenExpiresAt: Date;
    refreshTokenExpiresAt: Date;
    tokenGrant?: string;
  }): Promise<UserTokenRecord[]> {
    const grant = params.tokenGrant || 'all';
    const ip = params.ipAddress && params.ipAddress !== 'unknown' ? params.ipAddress : null;

    return this.createMany([
      {
        user_id: params.userId,
        jti: params.jti,
        device_id: params.deviceId ?? null,
        auth_type: params.authType,
        token_type: 'access_token',
        token_grant: grant,
        ip_address: ip,
        expires_at: params.accessTokenExpiresAt.toISOString(),
      },
      {
        user_id: params.userId,
        jti: params.jti,
        device_id: params.deviceId ?? null,
        auth_type: params.authType,
        token_type: 'refresh_token',
        token_grant: grant,
        ip_address: ip,
        expires_at: params.refreshTokenExpiresAt.toISOString(),
      },
    ]);
  }

  async findActiveToken(params: {
    jti: string;
    userId: string;
    tokenType: TokenType;
  }): Promise<UserTokenRecord | null> {
    return this.findOne({
      jti: params.jti,
      user_id: params.userId,
      token_type: params.tokenType,
      expires_at: { $gt: new Date().toISOString() },
    });
  }

  async revokeByJti(jti: string, userId?: string): Promise<void> {
    await this.deleteMany(userId ? { jti, user_id: userId } : { jti });
  }

  async revokeAllForUser(userId: string): Promise<void> {
    await this.deleteMany({ user_id: userId });
  }

  async revokeDeviceTokens(userId: string, deviceId: string): Promise<void> {
    await this.deleteMany({ user_id: userId, device_id: deviceId });
  }
}
