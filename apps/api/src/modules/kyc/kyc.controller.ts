import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser } from '@app/common';
import {
  PresignKycDocDto,
  SavePayoutAccountsDto,
  SendPhoneOtpDto,
  SubmitKycDto,
  VerifyPhoneOtpDto,
} from './dto/kyc.dto';
import { KycService } from './kyc.service';

@ApiTags('kyc')
@ApiBearerAuth()
@Controller('v1/kyc')
export class KycController {
  constructor(private readonly kycService: KycService) {}

  @Get()
  @ApiOperation({
    summary: 'KYC level (none/basic/verified), masked payout accounts and requirements',
  })
  getStatus(@CurrentUser() user: AuthenticatedUser) {
    return this.kycService.getStatus(user.id);
  }

  @Post('phone/send-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send a 6-digit phone verification code (SMS vendor stubbed)' })
  sendOtp(@CurrentUser() user: AuthenticatedUser, @Body() dto: SendPhoneOtpDto) {
    return this.kycService.sendPhoneOtp(user.id, dto.phone);
  }

  @Post('phone/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify phone with the OTP' })
  verifyOtp(@CurrentUser() user: AuthenticatedUser, @Body() dto: VerifyPhoneOtpDto) {
    return this.kycService.verifyPhoneOtp(user.id, dto.phone, dto.code);
  }

  @Post('payout-accounts')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Save eSewa / Khalti IDs, bank account (encrypted), PayPal email and/or UPI ID' })
  savePayoutAccounts(@CurrentUser() user: AuthenticatedUser, @Body() dto: SavePayoutAccountsDto) {
    return this.kycService.savePayoutAccounts(user.id, dto);
  }

  @Post('documents/presign')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Signed upload URL for a KYC document (private bucket)' })
  presignDocument(@CurrentUser() user: AuthenticatedUser, @Body() dto: PresignKycDocDto) {
    return this.kycService.presignDocument(user.id, dto.file_name);
  }

  @Post('submit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit identity documents (+ optional payout accounts) for review' })
  submit(@CurrentUser() user: AuthenticatedUser, @Body() dto: SubmitKycDto) {
    return this.kycService.submit(user.id, dto);
  }
}
