import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import * as jwt from 'jsonwebtoken';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { mapSupabaseError } from './rpc-error.util';

export interface VerifiedJwtUser {
  id: string;
  email?: string;
}

@Injectable()
export class SupabaseService {
  public readonly admin: SupabaseClient;
  public readonly authClient: SupabaseClient;
  public readonly kycBucket: string;
  private readonly jwtSecret?: string;

  constructor(private readonly configService: ConfigService) {
    const url = this.configService.getOrThrow<string>('SUPABASE_URL');
    const serviceRoleKey = this.configService.getOrThrow<string>('SUPABASE_SERVICE_ROLE_KEY');
    const anonKey = this.configService.getOrThrow<string>('SUPABASE_ANON_KEY');
    this.jwtSecret = this.configService.get<string>('SUPABASE_JWT_SECRET') || undefined;
    this.kycBucket = this.configService.get<string>('SUPABASE_KYC_BUCKET') || 'kyc-documents';

    this.admin = createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    this.authClient = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  /**
   * Verifies a Supabase Auth access token. Uses local HS256 verification when
   * SUPABASE_JWT_SECRET is configured, otherwise validates against Supabase Auth API.
   */
  async verifyAccessToken(token: string): Promise<VerifiedJwtUser> {
    if (!token) {
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
    }

    if (this.jwtSecret) {
      try {
        const decoded = jwt.verify(token, this.jwtSecret) as jwt.JwtPayload;
        if (!decoded?.sub) {
          throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
        }
        return {
          id: decoded.sub,
          email: typeof decoded.email === 'string' ? decoded.email : undefined,
        };
      } catch (err: any) {
        if (err?.name === 'TokenExpiredError') {
          throw new AppException(ErrorCode.AUTH_TOKEN_EXPIRED);
        }
        if (err instanceof AppException) throw err;
        throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
      }
    }

    const { data, error } = await this.admin.auth.getUser(token);
    if (error || !data?.user) {
      const expired = error?.message?.toLowerCase().includes('expired');
      throw new AppException(
        expired ? ErrorCode.AUTH_TOKEN_EXPIRED : ErrorCode.AUTH_INVALID_CREDENTIALS,
      );
    }

    return {
      id: data.user.id,
      email: data.user.email,
    };
  }

  /** Executes an atomic PostgreSQL RPC and translates structured database errors. */
  async callRpc<T>(fnName: string, params: Record<string, unknown> = {}): Promise<T> {
    const { data, error } = await this.admin.rpc(fnName, params);
    if (error) {
      throw mapSupabaseError(error);
    }
    return data as T;
  }
}
