import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { JwtTokenService } from '@app/authentication';
import { AuthProviderType, ErrorCode, HashHelper, RequestedFor } from '@app/common';
import { SocialAuthProvider } from '@app/social-auth';
import { AuthService } from './auth.service';

describe('AuthService', () => {
  const usersRepo = {
    findByEmail: jest.fn(),
    findById: jest.fn(),
    ensureUserAndWallet: jest.fn(),
    updateAuthFields: jest.fn(),
    registerDevice: jest.fn(),
  };
  const userTokenRepo = {
    createSessionTokens: jest.fn(),
    findActiveToken: jest.fn(),
    revokeByJti: jest.fn(),
    revokeAllForUser: jest.fn(),
  };
  const otpRequestRepo = {
    createOtpRequest: jest.fn(),
    findLatestForEmail: jest.fn(),
    incrementFailedAttempts: jest.fn(),
    consumeByEmail: jest.fn(),
  };
  const walletRepo = {
    getWallet: jest.fn(),
  };
  const socialAuthService = {
    verifyToken: jest.fn(),
  };
  const emailService = {
    sendOtpEmail: jest.fn(),
  };
  const configService = {
    get: (key: string) => {
      const map: Record<string, string> = {
        JWT_ACCESS_TOKEN_SECRET: 'test_access_secret_key_123456',
        JWT_ACCESS_TOKEN_EXPIRE_IN: '15m',
        JWT_REFRESH_TOKEN_SECRET: 'test_refresh_secret_key_123456',
        JWT_REFRESH_TOKEN_EXPIRE_IN: '30d',
      };
      return map[key];
    },
  } as unknown as ConfigService;

  const jwtTokenService = new JwtTokenService(new JwtService());
  let service: AuthService;

  const makeUser = (overrides: Record<string, any> = {}) => ({
    id: 'user-uuid-1',
    email: 'alice@example.com',
    full_name: 'Alice',
    phone: null,
    phone_verified: false,
    email_verified: true,
    auth_provider: AuthProviderType.EMAIL,
    auth_provider_id: null,
    password_hash: null,
    profile_image: null,
    locale: 'en' as const,
    role: 'user',
    status: 'active',
    referral_code: 'ALICE123',
    referred_by: null,
    kyc_status: 'not_submitted',
    fraud_score: 0,
    invalid_login_count: 0,
    locked_until: null,
    last_logged_in_at: null,
    deletion_requested_at: null,
    is_deleted: false,
    deleted_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  });

  const makeWallet = () => ({
    user_id: 'user-uuid-1',
    balance_cached: 0,
    locked_balance: 0,
    lifetime_earned: 0,
    lifetime_withdrawn: 0,
    updated_at: new Date().toISOString(),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AuthService(
      configService,
      usersRepo as any,
      userTokenRepo as any,
      otpRequestRepo as any,
      walletRepo as any,
      jwtTokenService,
      socialAuthService as any,
      emailService as any,
    );
  });

  it('registers an email user, hashes password, sends OTP email, and strips password_hash from response', async () => {
    usersRepo.findByEmail.mockResolvedValue(null);
    const createdUser = makeUser({ email_verified: false, password_hash: 'salt:hash' });
    const wallet = makeWallet();
    usersRepo.ensureUserAndWallet.mockResolvedValue({ user: createdUser, wallet });
    emailService.sendOtpEmail.mockResolvedValue(true);

    const res = await service.register(
      { email: 'Alice@Example.com', password: 'Password123!', full_name: 'Alice' },
      '127.0.0.1',
    );

    expect(usersRepo.ensureUserAndWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'alice@example.com',
        authProvider: AuthProviderType.EMAIL,
        emailVerified: false,
        passwordHash: expect.stringContaining(':'),
      }),
    );
    expect(otpRequestRepo.createOtpRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'alice@example.com',
        requestedFor: RequestedFor.app_user_create_otp,
      }),
    );
    expect(emailService.sendOtpEmail).toHaveBeenCalled();
    expect(userTokenRepo.createSessionTokens).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-uuid-1', authType: 'email' }),
    );
    expect((res.user as any).password_hash).toBeUndefined();
    expect(res.access_token).toBeTruthy();
    expect(res.refresh_token).toBeTruthy();
  });

  it('locks account after 5 invalid password attempts and succeeds with valid password', async () => {
    const hash = await HashHelper.createHash('CorrectPass1!');
    const user = makeUser({ password_hash: hash, invalid_login_count: 4 });
    usersRepo.findByEmail.mockResolvedValue(user);

    await expect(
      service.login({ email: 'alice@example.com', password: 'WrongPassword' }),
    ).rejects.toMatchObject({ code: ErrorCode.AUTH_INVALID_CREDENTIALS });

    expect(usersRepo.updateAuthFields).toHaveBeenCalledWith(
      'user-uuid-1',
      expect.objectContaining({
        invalid_login_count: 5,
        locked_until: expect.any(String),
      }),
    );

    const cleanUser = makeUser({ password_hash: hash, invalid_login_count: 0 });
    usersRepo.findByEmail.mockResolvedValue(cleanUser);
    usersRepo.updateAuthFields.mockResolvedValue(cleanUser);
    walletRepo.getWallet.mockResolvedValue(makeWallet());

    const session = await service.login({
      email: 'alice@example.com',
      password: 'CorrectPass1!',
    });
    expect(session.access_token).toBeTruthy();
    expect(session.wallet.user_id).toBe('user-uuid-1');
  });

  it('auto-registers a new Google user and rejects email provider collisions', async () => {
    socialAuthService.verifyToken.mockResolvedValue({
      iss: 'https://accounts.google.com',
      aud: 'client-id',
      sub: 'google-123',
      email: 'google.user@gmail.com',
      email_verified: true,
      name: 'Google User',
      picture: 'https://example.com/pic.png',
      iat: '1',
      exp: '9999999999',
    });

    usersRepo.findByEmail.mockResolvedValue(null);
    const googleUser = makeUser({
      email: 'google.user@gmail.com',
      auth_provider: AuthProviderType.GOOGLE,
      auth_provider_id: 'google-123',
    });
    usersRepo.ensureUserAndWallet.mockResolvedValue({ user: googleUser, wallet: makeWallet() });

    const res = await service.loginWithGoogle({ id_token: 'google-id-tok', referral_code: 'REF1' });

    expect(socialAuthService.verifyToken).toHaveBeenCalledWith({
      idToken: 'google-id-tok',
      socialAuthProvider: SocialAuthProvider.google,
    });
    expect(usersRepo.ensureUserAndWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'google.user@gmail.com',
        authProvider: AuthProviderType.GOOGLE,
        authProviderId: 'google-123',
        emailVerified: true,
        referralCode: 'REF1',
      }),
    );
    expect(res.user.email).toBe('google.user@gmail.com');

    // Collision with an existing email-password user
    usersRepo.findByEmail.mockResolvedValue(makeUser({ auth_provider: AuthProviderType.EMAIL }));
    await expect(service.loginWithGoogle({ id_token: 'google-id-tok' })).rejects.toMatchObject({
      code: ErrorCode.DUPLICATE_ACCOUNT,
    });
  });

  it('verifies email OTP login and enforces max OTP attempt limits', async () => {
    otpRequestRepo.findLatestForEmail.mockResolvedValue({
      id: 'otp-1',
      email: 'otp@example.com',
      verification_code: '654321',
      requested_for: RequestedFor.app_login,
      failed_attempts: 0,
      expires_by: Math.floor(Date.now() / 1000) + 120,
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });

    await expect(
      service.verifyEmailOtp({ email: 'otp@example.com', otp: '000000' }),
    ).rejects.toMatchObject({ code: ErrorCode.AUTH_INVALID_CREDENTIALS });
    expect(otpRequestRepo.incrementFailedAttempts).toHaveBeenCalledWith('otp-1', 0);

    usersRepo.findByEmail.mockResolvedValue(null);
    usersRepo.ensureUserAndWallet.mockResolvedValue({
      user: makeUser({ email: 'otp@example.com' }),
      wallet: makeWallet(),
    });

    const res = await service.verifyEmailOtp({ email: 'otp@example.com', otp: '654321' });
    expect(otpRequestRepo.consumeByEmail).toHaveBeenCalledWith(
      'otp@example.com',
      RequestedFor.app_login,
    );
    expect(userTokenRepo.createSessionTokens).toHaveBeenCalledWith(
      expect.objectContaining({ authType: 'email_otp' }),
    );
    expect(res.access_token).toBeTruthy();
  });

  it('rotates refresh tokens and revokes all sessions on resetPassword', async () => {
    const pair = jwtTokenService.generateTokenPair(
      { sub: 'user-uuid-1', email: 'alice@example.com', role: 'user', jti: 'old-jti' },
      {
        accessTokenSecret: 'test_access_secret_key_123456',
        accessTokenExpiryMs: '15m',
        refreshTokenSecret: 'test_refresh_secret_key_123456',
        refreshTokenExpiryMs: '30d',
      },
    );

    userTokenRepo.findActiveToken.mockResolvedValue({
      id: 'tok-1',
      user_id: 'user-uuid-1',
      jti: 'old-jti',
      device_id: 'dev-1',
      auth_type: 'email',
      token_type: 'refresh_token',
    });
    usersRepo.findById.mockResolvedValue(makeUser());
    walletRepo.getWallet.mockResolvedValue(makeWallet());

    const refreshed = await service.refresh({ refresh_token: pair.refreshToken });
    expect(userTokenRepo.revokeByJti).toHaveBeenCalledWith('old-jti', 'user-uuid-1');
    expect(refreshed.access_token).toBeTruthy();
    expect(refreshed.refresh_token).toBeTruthy();

    otpRequestRepo.findLatestForEmail.mockResolvedValue({
      id: 'otp-2',
      email: 'alice@example.com',
      verification_code: '999999',
      requested_for: RequestedFor.forgot_password_otp,
      failed_attempts: 0,
      expires_by: Math.floor(Date.now() / 1000) + 120,
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });
    usersRepo.findByEmail.mockResolvedValue(makeUser());

    const resetRes = await service.resetPassword({
      email: 'alice@example.com',
      otp: '999999',
      new_password: 'NewPassword123!',
    });
    expect(resetRes.reset).toBe(true);
    expect(userTokenRepo.revokeAllForUser).toHaveBeenCalledWith('user-uuid-1');
  });
});
