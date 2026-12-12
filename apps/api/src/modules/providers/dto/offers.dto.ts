import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString, IsUUID } from 'class-validator';

export enum OfferType {
  CPI = 'cpi',
  CPE = 'cpe',
  CPL = 'cpl',
  CPA = 'cpa',
  SURVEY = 'survey',
  VIDEO = 'video',
}

export class OfferSegmentDto {
  @ApiProperty({ example: '5a1b2c3d-4e5f-6789-0123-456789abcdef' })
  @IsUUID()
  id!: string;

  @ApiProperty({ example: 'Quick Survey - 5 min' })
  @IsString()
  title!: string;

  @ApiPropertyOptional({ example: 'Short survey about mobile apps', nullable: true })
  @IsOptional()
  @IsString()
  description?: string | null;

  @ApiProperty({ enum: OfferType, example: 'survey' })
  @IsEnum(OfferType)
  type!: OfferType;

  @ApiProperty({ example: 100, description: 'User-facing reward in coins' })
  payout_coins!: number;

  @ApiPropertyOptional({ example: 'https://cdn.example.com/icon.png', nullable: true })
  @IsOptional()
  @IsString()
  icon_url?: string | null;

  @ApiProperty({ example: ['survey'] })
  categories!: string[];

  @ApiProperty({ example: 1 })
  sort_order!: number;
}

export class OfferListResponseDto {
  @ApiProperty({ type: [OfferSegmentDto] })
  data!: OfferSegmentDto[];

  @ApiProperty()
  pagination!: {
    total: number;
    hasNextPage: boolean;
  };
}

export class ClickOfferResponseDto {
  @ApiProperty({ example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' })
  @IsUUID()
  click_id!: string;

  @ApiProperty({
    example: 'https://offers.example.com/track?user_id=...&click_id=...&gaid={{gaid}}',
    nullable: true,
  })
  @IsString()
  launch_url!: string | null;

  @ApiProperty({ example: 100 })
  payout_coins!: number;
}

export class ListOffersQueryDto {
  @ApiPropertyOptional({ example: 'cpx' })
  @IsOptional()
  @IsString()
  provider_id?: string;

  @ApiPropertyOptional({ enum: OfferType, example: 'survey' })
  @IsOptional()
  @IsEnum(OfferType)
  type?: OfferType;

  @ApiPropertyOptional({ example: 'NP', default: 'NP' })
  @IsOptional()
  @IsString()
  country?: string = 'NP';

  @ApiPropertyOptional({ example: 20 })
  limit?: number = 20;

  @ApiPropertyOptional({ example: 0 })
  skip?: number = 0;
}
