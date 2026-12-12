import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';

/** Parses duration strings such as '15m', '7d', '1h', '30s' into milliseconds. */
export function parseDurationToMs(duration: string): number {
  if (!duration) return 0;
  const match = String(duration).match(/^(\d+)(ms|s|m|h|d)$/i);
  if (!match) return Number(duration) || 0;
  const value = Number(match[1]);
  switch (match[2].toLowerCase()) {
    case 'ms':
      return value;
    case 's':
      return value * 1000;
    case 'm':
      return value * 60 * 1000;
    case 'h':
      return value * 60 * 60 * 1000;
    case 'd':
      return value * 24 * 60 * 60 * 1000;
    default:
      return value;
  }
}

export interface JwtTokenPairOptions {
  accessTokenSecret: string;
  accessTokenExpiryMs: string;
  refreshTokenSecret: string;
  refreshTokenExpiryMs: string;
}

export interface GeneratedTokenPair {
  accessToken: string;
  accessTokenExpiresIn: Date;
  refreshToken: string;
  refreshTokenExpiresIn: Date;
}

@Injectable()
export class JwtTokenService {
  constructor(private readonly jwtService: JwtService) {}

  /** Generates the access & refresh JWT token pair. */
  generateTokenPair(
    payload: Record<string, any>,
    options: JwtTokenPairOptions,
  ): GeneratedTokenPair {
    try {
      const { accessTokenSecret, accessTokenExpiryMs, refreshTokenSecret, refreshTokenExpiryMs } =
        options;
      const access_token = this.jwtService.sign(payload, {
        secret: accessTokenSecret,
        expiresIn: accessTokenExpiryMs,
      });
      const refresh_token = this.jwtService.sign(payload, {
        secret: refreshTokenSecret,
        expiresIn: refreshTokenExpiryMs,
      });
      const now = Date.now();
      return {
        accessToken: access_token,
        accessTokenExpiresIn: new Date(now + parseDurationToMs(accessTokenExpiryMs)),
        refreshToken: refresh_token,
        refreshTokenExpiresIn: new Date(now + parseDurationToMs(refreshTokenExpiryMs)),
      };
    } catch (_error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, 'Failed to generate authentication tokens.');
    }
  }

  /** Generates biometric JWT token for quick re-authentication. */
  generateTokenForBiometric(
    payload: Record<string, any>,
    options: { biometricTokenSecret: string; biometricTokenExpiryMs: string },
  ): { biometricToken: string; biometricTokenExpiresIn: Date } {
    try {
      const { biometricTokenSecret, biometricTokenExpiryMs } = options;
      const biometricToken = this.jwtService.sign(payload, {
        secret: biometricTokenSecret,
        expiresIn: biometricTokenExpiryMs,
      });
      return {
        biometricToken,
        biometricTokenExpiresIn: new Date(Date.now() + parseDurationToMs(biometricTokenExpiryMs)),
      };
    } catch (_error) {
      throw new AppException(ErrorCode.INTERNAL_ERROR, 'Failed to generate biometric token.');
    }
  }

  verifyToken<T extends object = Record<string, any>>(token: string, secret: string): T {
    try {
      return this.jwtService.verify<T>(token, { secret });
    } catch (err: any) {
      if (err?.name === 'TokenExpiredError') {
        throw new AppException(ErrorCode.AUTH_TOKEN_EXPIRED);
      }
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
    }
  }
}
