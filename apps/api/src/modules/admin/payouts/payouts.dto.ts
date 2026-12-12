import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const ADMIN_WITHDRAWAL_ACTIONS = [
  'approve',
  'reject',
  'review',
  'process',
  'mark_paid',
  'mark_failed',
] as const;
export type AdminWithdrawalAction = (typeof ADMIN_WITHDRAWAL_ACTIONS)[number];

export class WithdrawalActionDto {
  @ApiProperty({ enum: ADMIN_WITHDRAWAL_ACTIONS })
  @IsIn(ADMIN_WITHDRAWAL_ACTIONS as unknown as string[])
  action!: AdminWithdrawalAction;

  @ApiPropertyOptional({ description: 'Required for reject and mark_failed' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @ApiPropertyOptional({ description: 'Required for mark_paid', example: 'ESEWA-TX-987654' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  tx_reference?: string;

  @ApiPropertyOptional({ description: 'Internal admin note' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class CreatePayoutBatchDto {
  @ApiProperty({ enum: ['esewa', 'khalti', 'bank', 'paypal', 'upi'] })
  @IsIn(['esewa', 'khalti', 'bank', 'paypal', 'upi'])
  method!: 'esewa' | 'khalti' | 'bank' | 'paypal' | 'upi';

  @ApiPropertyOptional({ default: 500, maximum: 2000 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2000)
  limit?: number;
}

export class MarkBatchPaidDto {
  @ApiProperty({ example: 'ESEWA-BULK-2026-11-29-01' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  tx_reference!: string;
}

export class ListFraudFlagsQueryDto {
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  resolved?: boolean;

  @ApiPropertyOptional({ enum: ['low', 'medium', 'high', 'critical'] })
  @IsOptional()
  @IsIn(['low', 'medium', 'high', 'critical'])
  severity?: 'low' | 'medium' | 'high' | 'critical';
}
