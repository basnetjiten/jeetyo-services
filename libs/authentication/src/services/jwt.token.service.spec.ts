import { JwtService } from '@nestjs/jwt';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { JwtTokenService, parseDurationToMs } from './jwt.token.service';

describe('JwtTokenService', () => {
  const jwtTokenService = new JwtTokenService(new JwtService());
  const options = {
    accessTokenSecret: 'test_access_secret_123456',
    accessTokenExpiryMs: '15m',
    refreshTokenSecret: 'test_refresh_secret_123456',
    refreshTokenExpiryMs: '7d',
  };

  it('parses human durations into milliseconds accurately', () => {
    expect(parseDurationToMs('500ms')).toBe(500);
    expect(parseDurationToMs('30s')).toBe(30_000);
    expect(parseDurationToMs('15m')).toBe(900_000);
    expect(parseDurationToMs('2h')).toBe(7_200_000);
    expect(parseDurationToMs('7d')).toBe(604_800_000);
  });

  it('generates and verifies access and refresh token pairs', () => {
    const pair = jwtTokenService.generateTokenPair(
      { sub: 'user-1', email: 'user@example.com', jti: 'jti-1' },
      options,
    );

    expect(pair.accessToken).toBeTruthy();
    expect(pair.refreshToken).toBeTruthy();
    expect(pair.accessTokenExpiresIn.getTime()).toBeGreaterThan(Date.now());
    expect(pair.refreshTokenExpiresIn.getTime()).toBeGreaterThan(
      pair.accessTokenExpiresIn.getTime(),
    );

    const decodedAccess = jwtTokenService.verifyToken<{ sub: string; jti: string }>(
      pair.accessToken,
      options.accessTokenSecret,
    );
    expect(decodedAccess.sub).toBe('user-1');
    expect(decodedAccess.jti).toBe('jti-1');
  });

  it('throws AUTH_INVALID_CREDENTIALS for invalid secrets and AUTH_TOKEN_EXPIRED when expired', () => {
    const pair = jwtTokenService.generateTokenPair({ sub: 'user-1' }, options);

    expect(() => jwtTokenService.verifyToken(pair.accessToken, 'wrong-secret')).toThrow(
      AppException,
    );

    const expiredPair = jwtTokenService.generateTokenPair(
      { sub: 'user-1' },
      { ...options, accessTokenExpiryMs: '-10s' },
    );

    try {
      jwtTokenService.verifyToken(expiredPair.accessToken, options.accessTokenSecret);
      fail('Expected expired token to throw');
    } catch (err: any) {
      expect(err).toBeInstanceOf(AppException);
      expect(err.code).toBe(ErrorCode.AUTH_TOKEN_EXPIRED);
    }
  });
});
