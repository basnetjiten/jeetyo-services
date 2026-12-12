import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'crypto';
import { JwtTokenService } from '@app/authentication';
import {
  AuthProviderType,
  ConfigVariableService,
  ErrorCode,
  generateOtpCode,
  HashHelper,
  RequestedFor,
} from '@app/common';
import { AppException } from '@app/common/exceptions/app.exception';
import {
  AuthType,
  OtpRequestRepository,
  SafeUserProfileRecord,
  UserProfileRecord,
  UsersRepository,
  UserTokenRepository,
  WalletRecord,
  WalletRepository,
} from '@app/data-access';
import { EmailService } from '@app/email';
import { SocialAuthProvider, SocialAuthService } from '@app/social-auth';
import { AUTH_CONSTANTS } from '@api/constants/auth';
import {
  ForgotPasswordDto,
  GoogleLoginDto,
  LoginDto,
  RefreshTokenDto,
  RegisterDeviceDto,
  RegisterDto,
  ResetPasswordDto,
  SendEmailOtpDto,
  VerifyEmailOtpDto,
} from '../dto/auth.dto';

export interface AuthSessionResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  user: SafeUserProfileRecord;
  wallet: WalletRecord;
}

interface DeviceTrackingInput {
  device_id?: string;
  platform?: 'android' | 'ios' | 'web';
  device_model?: string;
  app_version?: string;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly usersRepo: UsersRepository,
    private readonly userTokenRepo: UserTokenRepository,
    private readonly otpRequestRepo: OtpRequestRepository,
    private readonly walletRepo: WalletRepository,
    private readonly jwtTokenService: JwtTokenService,
    private readonly socialAuthService: SocialAuthService,
    private readonly emailService: EmailService,
  ) {}

  hashDeviceId(rawDeviceId: string): string {
    return createHash('sha256').update(rawDeviceId.trim()).digest('hex');
  }

  /** Registers a new email+password user, initializes wallet, sends verification OTP, and issues tokens. */
  async register(dto: RegisterDto, ip?: string): Promise<AuthSessionResponse> {
    const email = dto.email.toLowerCase().trim();
    const existing = await this.usersRepo.findByEmail(email);
    if (existing) {
      throw new AppException(
        ErrorCode.DUPLICATE_ACCOUNT,
        'An account with this email already exists.',
      );
    }

    const passwordHash = await HashHelper.createHash(dto.password);
    const ensured = await this.usersRepo.ensureUserAndWallet({
      email,
      fullName: dto.full_name?.trim() || null,
      referralCode: dto.referral_code,
      authProvider: AuthProviderType.EMAIL,
      passwordHash,
      emailVerified: false,
    });

    await this.maybeRegisterDevice(ensured.user.id, dto, ip);

    const otpSent = await this.createAndSendOtp({
      email,
      requestedFor: RequestedFor.app_user_create_otp,
      deviceId: dto.device_id,
      ip,
    });
    if (!otpSent.emailDelivered) {
      this.logger.warn(`Verification OTP email could not be delivered for ${email}`);
    }

    return this.issueSessionTokens({
      user: ensured.user,
      wallet: ensured.wallet,
      authType: 'email',
      deviceId: dto.device_id,
      ip,
    });
  }

  /** Signs in with email & password, enforcing brute-force lockout and rotating session JTIs. */
  async login(dto: LoginDto, ip?: string): Promise<AuthSessionResponse> {
    const email = dto.email.toLowerCase().trim();
    const user = await this.usersRepo.findByEmail(email);
    if (!user) {
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
    }

    this.assertAccountCanSignIn(user);

    if (!user.password_hash) {
      const hint =
        user.auth_provider === AuthProviderType.GOOGLE
          ? 'This account uses Google Sign-In. Please continue with Google or Email OTP.'
          : 'Password login is not enabled for this account. Please sign in with Email OTP.';
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS, hint);
    }

    const matches = await HashHelper.compare(dto.password, user.password_hash);
    if (!matches) {
      const nextCount = (user.invalid_login_count || 0) + 1;
      const shouldLock = nextCount >= AUTH_CONSTANTS.LOGIN_MAX_ATTEMPTS;
      await this.usersRepo.updateAuthFields(user.id, {
        invalid_login_count: nextCount,
        locked_until: shouldLock
          ? new Date(Date.now() + AUTH_CONSTANTS.LOGIN_LOCK_MS).toISOString()
          : null,
      });
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
    }

    const updatedUser =
      (await this.usersRepo.updateAuthFields(user.id, {
        invalid_login_count: 0,
        locked_until: null,
        last_logged_in_at: new Date().toISOString(),
      })) || user;

    await this.maybeRegisterDevice(updatedUser.id, dto, ip);

    return this.issueSessionTokens({
      user: updatedUser,
      authType: 'email',
      deviceId: dto.device_id,
      ip,
    });
  }

  /**
   * Verifies a Google Sign-In ID token and signs in or auto-registers the user
   * with a funded zero-balance wallet.
   */
  async loginWithGoogle(dto: GoogleLoginDto, ip?: string): Promise<AuthSessionResponse> {
    const googleProfile = await this.socialAuthService.verifyToken({
      idToken: dto.id_token,
      socialAuthProvider: SocialAuthProvider.google,
    });

    const email = googleProfile.email.toLowerCase().trim();
    const fullName =
      googleProfile.name?.trim() ||
      [googleProfile.given_name, googleProfile.family_name].filter(Boolean).join(' ').trim() ||
      null;

    const existing = await this.usersRepo.findByEmail(email);

    if (existing) {
      if (existing.auth_provider !== AuthProviderType.GOOGLE) {
        throw new AppException(
          ErrorCode.DUPLICATE_ACCOUNT,
          'An account with this email already exists. Please sign in with your email and password or Email OTP.',
        );
      }

      if (existing.auth_provider_id && existing.auth_provider_id !== googleProfile.sub) {
        throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS, 'Google account mismatch.');
      }

      this.assertAccountCanSignIn(existing);

      const updated =
        (await this.usersRepo.updateAuthFields(existing.id, {
          auth_provider_id: existing.auth_provider_id || googleProfile.sub,
          email_verified: true,
          full_name: existing.full_name || fullName,
          profile_image: existing.profile_image || googleProfile.picture || null,
          invalid_login_count: 0,
          locked_until: null,
          last_logged_in_at: new Date().toISOString(),
        })) || existing;

      await this.maybeRegisterDevice(updated.id, dto, ip);

      return this.issueSessionTokens({
        user: updated,
        authType: 'google',
        deviceId: dto.device_id,
        ip,
      });
    }

    const ensured = await this.usersRepo.ensureUserAndWallet({
      email,
      fullName,
      referralCode: dto.referral_code,
      authProvider: AuthProviderType.GOOGLE,
      authProviderId: googleProfile.sub,
      emailVerified: true,
      profileImage: googleProfile.picture || null,
    });

    await this.maybeRegisterDevice(ensured.user.id, dto, ip);

    return this.issueSessionTokens({
      user: ensured.user,
      wallet: ensured.wallet,
      authType: 'google',
      deviceId: dto.device_id,
      ip,
    });
  }

  /** Sends a numeric verification or passwordless-login OTP code via EmailModule. */
  async sendEmailOtp(dto: SendEmailOtpDto, ip?: string) {
    const email = dto.email.toLowerCase().trim();
    const requestedFor = dto.requested_for ?? RequestedFor.app_login;

    if (requestedFor === RequestedFor.app_user_create_otp) {
      const existing = await this.usersRepo.findByEmail(email);
      if (!existing) {
        throw new AppException(ErrorCode.NOT_FOUND, 'Account not found.');
      }
      if (existing.email_verified) {
        return { sent: false, already_verified: true, expires_in_sec: 0 };
      }
    }

    if (requestedFor === RequestedFor.forgot_password_otp) {
      return this.forgotPassword({ email, device_id: dto.device_id }, ip);
    }

    const result = await this.createAndSendOtp({
      email,
      requestedFor,
      deviceId: dto.device_id,
      ip,
    });

    return {
      sent: true,
      expires_in_sec: result.expiresInSec,
    };
  }

  /** Verifies an email OTP (email verification or passwordless email OTP login/registration). */
  async verifyEmailOtp(dto: VerifyEmailOtpDto, ip?: string): Promise<AuthSessionResponse> {
    const email = dto.email.toLowerCase().trim();
    const requestedFor = dto.requested_for ?? RequestedFor.app_login;

    if (requestedFor === RequestedFor.forgot_password_otp) {
      throw new AppException(
        ErrorCode.VALIDATION_ERROR,
        'Use /v1/auth/reset-password to complete a password reset OTP.',
      );
    }

    await this.verifyAndConsumeOtp(email, dto.otp, requestedFor);

    const existing = await this.usersRepo.findByEmail(email);
    let user: UserProfileRecord;
    let wallet: WalletRecord | undefined;

    if (existing) {
      this.assertAccountCanSignIn(existing);
      user =
        (await this.usersRepo.updateAuthFields(existing.id, {
          email_verified: true,
          invalid_login_count: 0,
          locked_until: null,
          last_logged_in_at: new Date().toISOString(),
        })) || existing;
    } else {
      if (requestedFor === RequestedFor.app_user_create_otp) {
        throw new AppException(ErrorCode.NOT_FOUND, 'Account not found.');
      }
      const ensured = await this.usersRepo.ensureUserAndWallet({
        email,
        fullName: dto.full_name?.trim() || null,
        referralCode: dto.referral_code,
        authProvider: AuthProviderType.EMAIL,
        emailVerified: true,
      });
      user = ensured.user;
      wallet = ensured.wallet;
    }

    await this.maybeRegisterDevice(user.id, dto, ip);

    return this.issueSessionTokens({
      user,
      wallet,
      authType: 'email_otp',
      deviceId: dto.device_id,
      ip,
    });
  }

  /** Rotates refresh token JTI and issues a new JWT access/refresh pair. */
  async refresh(dto: RefreshTokenDto, ip?: string) {
    const jwtConfig = ConfigVariableService.jwtTokenConfig(this.configService);
    const payload = this.jwtTokenService.verifyToken<{
      sub?: string;
      jti?: string;
      deviceId?: string | null;
    }>(dto.refresh_token, jwtConfig.refreshTokenSecret);

    if (!payload?.sub || !payload?.jti) {
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
    }

    const tokenRow = await this.userTokenRepo.findActiveToken({
      jti: payload.jti,
      userId: payload.sub,
      tokenType: 'refresh_token',
    });
    if (!tokenRow) {
      throw new AppException(ErrorCode.AUTH_TOKEN_EXPIRED);
    }

    const user = await this.usersRepo.findById(payload.sub);
    if (!user) {
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
    }
    this.assertAccountCanSignIn(user);

    await this.userTokenRepo.revokeByJti(payload.jti, user.id);

    const session = await this.issueSessionTokens({
      user,
      authType: tokenRow.auth_type,
      deviceId: tokenRow.device_id ?? payload.deviceId ?? undefined,
      ip,
    });

    return {
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      expires_in: session.expires_in,
    };
  }

  async logout(userId: string, jti?: string) {
    if (jti) {
      await this.userTokenRepo.revokeByJti(jti, userId);
    } else {
      await this.userTokenRepo.revokeAllForUser(userId);
    }
    return { logged_out: true };
  }

  async logoutAll(userId: string) {
    await this.userTokenRepo.revokeAllForUser(userId);
    return { logged_out: true, all_devices: true };
  }

  async forgotPassword(dto: ForgotPasswordDto, ip?: string) {
    const email = dto.email.toLowerCase().trim();
    const user = await this.usersRepo.findByEmail(email);
    const expiresInSec = Math.floor(AUTH_CONSTANTS.OTP_EXPIRY_MS / 1000);

    // Avoid leaking account existence or ban status via password-reset enumeration
    if (!user || user.status === 'banned') {
      return { sent: true, expires_in_sec: expiresInSec };
    }

    const result = await this.createAndSendOtp({
      email,
      requestedFor: RequestedFor.forgot_password_otp,
      deviceId: dto.device_id,
      ip,
    });

    return { sent: true, expires_in_sec: result.expiresInSec };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const email = dto.email.toLowerCase().trim();
    await this.verifyAndConsumeOtp(email, dto.otp, RequestedFor.forgot_password_otp);

    const user = await this.usersRepo.findByEmail(email);
    if (!user) {
      throw new AppException(ErrorCode.NOT_FOUND, 'Account not found.');
    }

    this.assertAccountCanSignIn(user);

    const passwordHash = await HashHelper.createHash(dto.new_password);
    await this.usersRepo.updateAuthFields(user.id, {
      password_hash: passwordHash,
      email_verified: true,
      invalid_login_count: 0,
      locked_until: null,
    });

    await this.userTokenRepo.revokeAllForUser(user.id);
    return { reset: true };
  }

  async registerDevice(userId: string, dto: RegisterDeviceDto, ip?: string) {
    return this.usersRepo.registerDevice({
      userId,
      deviceIdHash: this.hashDeviceId(dto.device_id),
      platform: dto.platform,
      deviceModel: dto.device_model,
      appVersion: dto.app_version,
      ip,
    });
  }

  private assertAccountCanSignIn(user: UserProfileRecord): void {
    if (user.status === 'banned') {
      throw new AppException(ErrorCode.ACCOUNT_BANNED);
    }
    if (user.status === 'suspended') {
      throw new AppException(ErrorCode.ACCOUNT_SUSPENDED);
    }
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      throw new AppException(
        ErrorCode.RATE_LIMITED,
        'Account temporarily locked due to failed login attempts. Please try again later.',
      );
    }
  }

  private async maybeRegisterDevice(
    userId: string,
    dto: DeviceTrackingInput,
    ip?: string,
  ): Promise<void> {
    if (!dto.device_id) return;
    await this.usersRepo.registerDevice({
      userId,
      deviceIdHash: this.hashDeviceId(dto.device_id),
      platform: dto.platform || 'android',
      deviceModel: dto.device_model,
      appVersion: dto.app_version,
      ip,
    });
  }

  private async issueSessionTokens(params: {
    user: UserProfileRecord;
    wallet?: WalletRecord;
    authType: AuthType;
    deviceId?: string;
    ip?: string;
  }): Promise<AuthSessionResponse> {
    const jti = randomUUID();
    const jwtConfig = ConfigVariableService.jwtTokenConfig(this.configService);
    const pair = this.jwtTokenService.generateTokenPair(
      {
        sub: params.user.id,
        email: params.user.email,
        role: params.user.role,
        jti,
        deviceId: params.deviceId ?? null,
      },
      jwtConfig,
    );

    await this.userTokenRepo.createSessionTokens({
      userId: params.user.id,
      jti,
      deviceId: params.deviceId ?? null,
      authType: params.authType,
      ipAddress: params.ip ?? null,
      accessTokenExpiresAt: pair.accessTokenExpiresIn,
      refreshTokenExpiresAt: pair.refreshTokenExpiresIn,
    });

    const wallet = params.wallet ?? (await this.walletRepo.getWallet(params.user.id));

    return {
      access_token: pair.accessToken,
      refresh_token: pair.refreshToken,
      expires_in: Math.max(
        1,
        Math.floor((pair.accessTokenExpiresIn.getTime() - Date.now()) / 1000),
      ),
      user: UsersRepository.sanitizeUser(params.user),
      wallet,
    };
  }

  private async createAndSendOtp(params: {
    email: string;
    requestedFor: RequestedFor;
    deviceId?: string;
    ip?: string;
  }): Promise<{ expiresInSec: number; emailDelivered: boolean }> {
    const otp = String(generateOtpCode());
    await this.otpRequestRepo.createOtpRequest({
      email: params.email,
      verificationCode: otp,
      requestedFor: params.requestedFor,
      expiresInMs: AUTH_CONSTANTS.OTP_EXPIRY_MS,
      deviceId: params.deviceId,
      ipAddress: params.ip,
    });

    const emailDelivered = await this.emailService.sendOtpEmail({
      to: params.email,
      otp,
      slug: params.requestedFor,
    });

    return {
      expiresInSec: Math.floor(AUTH_CONSTANTS.OTP_EXPIRY_MS / 1000),
      emailDelivered,
    };
  }

  private async verifyAndConsumeOtp(
    email: string,
    otp: string,
    requestedFor: RequestedFor,
  ): Promise<void> {
    const latest = await this.otpRequestRepo.findLatestForEmail(email, requestedFor);
    if (!latest) {
      throw new AppException(
        ErrorCode.AUTH_INVALID_CREDENTIALS,
        'Invalid or expired verification code.',
      );
    }

    if (latest.failed_attempts >= AUTH_CONSTANTS.OTP_MAX_ATTEMPTS) {
      throw new AppException(
        ErrorCode.RATE_LIMITED,
        'Too many failed verification attempts. Please request a new code.',
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec > latest.expires_by || new Date(latest.expires_at).getTime() < Date.now()) {
      throw new AppException(
        ErrorCode.AUTH_TOKEN_EXPIRED,
        'Verification code has expired. Please request a new code.',
      );
    }

    if (latest.verification_code !== otp.trim()) {
      await this.otpRequestRepo.incrementFailedAttempts(latest.id, latest.failed_attempts);
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS, 'Invalid verification code.');
    }

    await this.otpRequestRepo.consumeByEmail(email, requestedFor);
  }
}
