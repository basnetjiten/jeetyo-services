import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

export class WithdrawalOptionsQueryDto {
  @ApiPropertyOptional({
    enum: ['NPR', 'USD', 'INR'],
    description: "Defaults to the user's payout_currency setting",
  })
  @IsOptional()
  @IsIn(['NPR', 'USD', 'INR'])
  currency?: 'NPR' | 'USD' | 'INR';
}

export class RequestWithdrawalDto {
  @ApiProperty({
    enum: ['esewa', 'khalti', 'bank', 'paypal', 'upi'],
    description: 'Payout account comes from KYC. esewa/khalti/bank pay NPR, paypal pays USD, upi pays INR.',
  })
  @IsIn(['esewa', 'khalti', 'bank', 'paypal', 'upi'])
  method!: 'esewa' | 'khalti' | 'bank' | 'paypal' | 'upi';

  @ApiPropertyOptional({
    example: true,
    description: 'Withdraw the whole available balance (read at request time). Default when coins_amount is omitted.',
  })
  @IsOptional()
  @IsBoolean()
  withdraw_all?: boolean;

  @ApiPropertyOptional({
    example: 5000,
    description:
      'Specific amount (older apps). Ignored when withdraw_all is true. Must be at least the smallest tier of the method.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  coins_amount?: number;
}

export class CancelWithdrawalDto {
  @ApiPropertyOptional({ example: 'Changed my mind' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
