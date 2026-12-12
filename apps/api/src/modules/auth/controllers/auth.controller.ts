import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedUser, CurrentUser, extractClientIp, Public } from '@app/common';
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
import { AuthService } from '../services/auth.service';

@ApiTags('auth')
@Controller('v1')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Post('auth/register')
  @ApiOperation({ summary: 'Register with email & password, send OTP, and initialize wallet' })
  register(@Body() dto: RegisterDto, @Req() req: Request) {
    return this.authService.register(dto, extractClientIp(req));
  }

  @Public()
  @Post('auth/login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign in with email & password' })
  login(@Body() dto: LoginDto, @Req() req: Request) {
    return this.authService.login(dto, extractClientIp(req));
  }

  @Public()
  @Post('auth/google')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign in or register with a Google Sign-In ID token' })
  loginWithGoogle(@Body() dto: GoogleLoginDto, @Req() req: Request) {
    return this.authService.loginWithGoogle(dto, extractClientIp(req));
  }

  @Public()
  @Post('auth/otp/send')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send an email verification or login OTP code' })
  sendEmailOtp(@Body() dto: SendEmailOtpDto, @Req() req: Request) {
    return this.authService.sendEmailOtp(dto, extractClientIp(req));
  }

  @Public()
  @Post('auth/otp/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify an email OTP code and issue session tokens' })
  verifyEmailOtp(@Body() dto: VerifyEmailOtpDto, @Req() req: Request) {
    return this.authService.verifyEmailOtp(dto, extractClientIp(req));
  }

  @Public()
  @Post('auth/refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate JWT refresh token and issue fresh session tokens' })
  refresh(@Body() dto: RefreshTokenDto, @Req() req: Request) {
    return this.authService.refresh(dto, extractClientIp(req));
  }

  @ApiBearerAuth()
  @Post('auth/logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Invalidate the current device session JTI' })
  logout(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.logout(user.id, user.jti);
  }

  @ApiBearerAuth()
  @Post('auth/logout-all')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Invalidate all active sessions for the current user' })
  logoutAll(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.logoutAll(user.id);
  }

  @Public()
  @Post('auth/forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send a password reset OTP email' })
  forgotPassword(@Body() dto: ForgotPasswordDto, @Req() req: Request) {
    return this.authService.forgotPassword(dto, extractClientIp(req));
  }

  @Public()
  @Post('auth/reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify reset OTP, update password, and revoke existing sessions' })
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }

  @ApiBearerAuth()
  @Post('devices/register')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Register and fingerprint device for multi-account fraud detection' })
  registerDevice(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: RegisterDeviceDto,
    @Req() req: Request,
  ) {
    return this.authService.registerDevice(user.id, dto, extractClientIp(req));
  }
}
