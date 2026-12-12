import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

/** Nepal mobile: optional +977 / 977 prefix, then 97xxxxxxxx or 98xxxxxxxx. */
export const NEPAL_MOBILE_REGEX = /^(\+?977[- ]?)?9[78]\d{8}$/;

/** UPI virtual payment address: handle@bank (e.g. name@okaxis, 9876543210@ybl). */
export const UPI_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,255}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/;

export class SendPhoneOtpDto {
  @ApiProperty({ example: '9800000000' })
  @Matches(NEPAL_MOBILE_REGEX, { message: 'phone must be a Nepal mobile number (98XXXXXXXX)' })
  phone!: string;
}

export class VerifyPhoneOtpDto extends SendPhoneOtpDto {
  @ApiProperty({ example: '123456' })
  @Matches(/^\d{6}$/, { message: 'code must be 6 digits' })
  code!: string;
}

export class BankAccountDto {
  @ApiProperty({ example: 'Nabil Bank' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  bank_name!: string;

  @ApiProperty({ example: 'Ram Bahadur Thapa' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  account_name!: string;

  @ApiProperty({
    example: '01234567890123',
    description: 'Encrypted at rest; only last 4 are shown',
  })
  @Matches(/^[0-9]{6,20}$/, { message: 'account_number must be 6-20 digits' })
  account_number!: string;
}

export class SavePayoutAccountsDto {
  @ApiPropertyOptional({ example: '9800000000', description: 'eSewa ID (mobile)' })
  @IsOptional()
  @Matches(NEPAL_MOBILE_REGEX, { message: 'esewa_id must be a Nepal mobile number' })
  esewa_id?: string;

  @ApiPropertyOptional({ example: '9800000000', description: 'Khalti ID (mobile)' })
  @IsOptional()
  @Matches(NEPAL_MOBILE_REGEX, { message: 'khalti_id must be a Nepal mobile number' })
  khalti_id?: string;

  @ApiPropertyOptional({ type: BankAccountDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => BankAccountDto)
  bank?: BankAccountDto;

  @ApiPropertyOptional({ example: 'name@example.com', description: 'PayPal email (USD payouts)' })
  @IsOptional()
  @IsEmail({}, { message: 'paypal_email must be a valid email address' })
  @MaxLength(254)
  paypal_email?: string;

  @ApiPropertyOptional({ example: 'name@okaxis', description: 'UPI ID (INR payouts)' })
  @IsOptional()
  @Matches(UPI_ID_REGEX, { message: 'upi_id must look like name@bank' })
  upi_id?: string;
}

export class PresignKycDocDto {
  @ApiProperty({ example: 'front-citizenship.jpg' })
  @IsString()
  @MaxLength(120)
  file_name!: string;
}

/** Identity documents (+ optional payout accounts in the same call). */
export class SubmitKycDto extends SavePayoutAccountsDto {
  @ApiProperty({ example: 'Ram Bahadur Thapa' })
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  full_name!: string;

  @ApiProperty({ example: '1998-04-12' })
  @IsDateString({ strict: true })
  dob!: string;

  @ApiProperty({ enum: ['citizenship', 'passport', 'driving_license'] })
  @IsIn(['citizenship', 'passport', 'driving_license'])
  document_type!: 'citizenship' | 'passport' | 'driving_license';

  @ApiProperty({ example: '12-01-71-01234', description: 'Encrypted at rest' })
  @IsString()
  @MinLength(4)
  @MaxLength(40)
  document_number!: string;

  @ApiProperty({ description: 'Storage path returned by /kyc/documents/presign' })
  @IsString()
  @IsNotEmpty()
  document_front_path!: string;

  @ApiPropertyOptional({ description: 'Required for citizenship and driving licence' })
  @IsOptional()
  @IsString()
  document_back_path?: string;
}

export class ReviewKycDto {
  @ApiProperty()
  @IsBoolean()
  approved!: boolean;

  @ApiPropertyOptional({ description: 'Required when rejecting' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
