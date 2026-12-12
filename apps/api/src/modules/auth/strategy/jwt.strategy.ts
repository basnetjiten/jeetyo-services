import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { Request } from 'express';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { AuthenticatedUser, ConfigVariableService, ErrorCode } from '@app/common';
import { AppException } from '@app/common/exceptions/app.exception';
import { UsersRepository, UserTokenRepository } from '@app/data-access';

export interface AccessJwtPayload {
  sub?: string;
  email?: string;
  role?: string;
  jti?: string;
  deviceId?: string | null;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    configService: ConfigService,
    private readonly userTokenRepo: UserTokenRepository,
    private readonly usersRepo: UsersRepository,
  ) {
    const jwtConfig = ConfigVariableService.jwtTokenConfig(configService);
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: jwtConfig.accessTokenSecret,
      passReqToCallback: true,
    });
  }

  async validate(req: Request, payload: AccessJwtPayload): Promise<AuthenticatedUser> {
    if (!payload?.sub || !payload?.jti) {
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
    }

    const tokenRow = await this.userTokenRepo.findActiveToken({
      jti: payload.jti,
      userId: payload.sub,
      tokenType: 'access_token',
    });

    if (!tokenRow) {
      throw new AppException(ErrorCode.AUTH_TOKEN_EXPIRED);
    }

    const user = await this.usersRepo.findById(payload.sub);
    if (!user) {
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
    }
    if (user.status === 'banned') {
      throw new AppException(ErrorCode.ACCOUNT_BANNED);
    }
    if (user.status === 'suspended') {
      throw new AppException(ErrorCode.ACCOUNT_SUSPENDED);
    }

    const authHeader = req.header('authorization') || '';
    const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    return {
      id: user.id,
      email: user.email,
      role: user.role as AuthenticatedUser['role'],
      status: user.status as AuthenticatedUser['status'],
      kycStatus: user.kyc_status as AuthenticatedUser['kycStatus'],
      locale: user.locale || 'en',
      jti: payload.jti,
      deviceId: payload.deviceId ?? undefined,
      accessToken,
    };
  }
}
