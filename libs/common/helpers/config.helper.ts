import { ConfigService } from '@nestjs/config';

export class ConfigVariableService {
  static jwtTokenConfig(config?: ConfigService) {
    return {
      accessTokenSecret:
        config?.get<string>('JWT_ACCESS_TOKEN_SECRET') || process.env.JWT_ACCESS_TOKEN_SECRET || '',
      accessTokenExpiryMs:
        config?.get<string>('JWT_ACCESS_TOKEN_EXPIRE_IN') ||
        process.env.JWT_ACCESS_TOKEN_EXPIRE_IN ||
        '15m',
      refreshTokenSecret:
        config?.get<string>('JWT_REFRESH_TOKEN_SECRET') ||
        process.env.JWT_REFRESH_TOKEN_SECRET ||
        '',
      refreshTokenExpiryMs:
        config?.get<string>('JWT_REFRESH_TOKEN_EXPIRE_IN') ||
        process.env.JWT_REFRESH_TOKEN_EXPIRE_IN ||
        '30d',
    };
  }
}
