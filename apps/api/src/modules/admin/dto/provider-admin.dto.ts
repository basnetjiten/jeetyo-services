import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';

export class CreateProviderDto {
  @ApiProperty({
    example: 'new_provider',
    description: 'Unique provider code (lowercase, no spaces)',
  })
  @IsString()
  @IsNotEmpty()
  code!: string;

  @ApiProperty({ example: 'New Provider' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiProperty({ enum: ['offerwall', 'survey', 'video', 'ads'], example: 'offerwall' })
  @IsString()
  @IsNotEmpty()
  type!: 'offerwall' | 'survey' | 'video' | 'ads';

  @ApiPropertyOptional({ example: 'secret-key-for-signature-verification' })
  @IsOptional()
  @IsString()
  secret_key?: string;

  @ApiPropertyOptional({ example: ['127.0.0.1', '10.0.0.0/8'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ip_allowlist?: string[];

  @ApiPropertyOptional({ example: { rev_share_bps: 3000, custom_field: 'value' } })
  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;
}

export class UpdateProviderDto {
  @ApiPropertyOptional({ example: 'New Provider Name' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  name?: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  is_enabled?: boolean;

  @ApiPropertyOptional({ example: 'new-secret-key' })
  @IsOptional()
  @IsString()
  secret_key?: string;

  @ApiPropertyOptional({ example: ['127.0.0.1', '10.0.0.0/8'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ip_allowlist?: string[];

  @ApiPropertyOptional({ example: { rev_share_bps: 3500, custom_field: 'updated' } })
  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;

  @ApiPropertyOptional({ example: 3000, description: 'Revenue share in basis points (1/100%)' })
  @IsOptional()
  @IsInt()
  @Min(0)
  rev_share_bps?: number;
}

export class ProviderResponseDto {
  @ApiProperty({ example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' })
  id!: string;

  @ApiProperty({ example: 'cpx' })
  code!: string;

  @ApiProperty({ example: 'CPX Research' })
  name!: string;

  @ApiProperty({ enum: ['offerwall', 'survey', 'video', 'ads'] })
  type!: 'offerwall' | 'survey' | 'video' | 'ads';

  @ApiProperty({ example: true })
  is_enabled!: boolean;

  @ApiProperty()
  config!: Record<string, unknown>;

  @ApiPropertyOptional({ example: 3000 })
  rev_share_bps?: number;

  @ApiProperty({ example: 15 })
  offers_count!: number;

  @ApiProperty({ example: 120 })
  clicks_today!: number;

  @ApiProperty({ example: 15 })
  conversions_today!: number;

  @ApiProperty({ example: '2026-11-28T10:30:00Z' })
  created_at!: string;
}

export class ProviderListResponseDto {
  @ApiProperty({ type: [ProviderResponseDto] })
  data!: ProviderResponseDto[];
}

export class TestPostbackDto {
  @ApiProperty({ example: 'user-uuid-here' })
  @IsString()
  @IsNotEmpty()
  user_id!: string;

  @ApiProperty({ example: 100 })
  @IsInt()
  @Min(1)
  payout_coins!: number;

  @ApiPropertyOptional({ example: 'offer-uuid-here' })
  @IsOptional()
  @IsString()
  offer_id?: string;
}

export class TestPostbackResponseDto {
  @ApiProperty({ example: true })
  success!: boolean;

  @ApiPropertyOptional({ example: 'Postback processed successfully' })
  message?: string;

  @ApiPropertyOptional()
  result?: Record<string, unknown>;
}
