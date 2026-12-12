import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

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

  @ApiProperty({
    example: 5000,
    description: 'Must be one of the tiers from GET /v1/withdrawals/options',
  })
  @IsInt()
  @Min(1)
  coins_amount!: number;
}

export class CancelWithdrawalDto {
  @ApiPropertyOptional({ example: 'Changed my mind' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
