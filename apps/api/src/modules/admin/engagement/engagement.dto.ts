import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { BasePaginationParams } from '@app/common';

const toBool = ({ value }: { value: unknown }) =>
  value === undefined || value === '' ? undefined : value === true || value === 'true';

export const ANDROID_PACKAGE_REGEX = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;

export class CreatePlaytimeConfigDto {
  @ApiProperty({ example: 'com.supercell.clashofclans' })
  @Matches(ANDROID_PACKAGE_REGEX, { message: 'package_name must be an Android package id' })
  @MaxLength(255)
  package_name!: string;

  @ApiProperty({ example: 'Clash of Clans' })
  @IsString()
  @MaxLength(120)
  app_name!: string;

  @ApiProperty({ minimum: 1, maximum: 100, example: 1 })
  @IsInt()
  @Min(1)
  @Max(100)
  coins_per_minute!: number;

  @ApiProperty({ minimum: 1, maximum: 480, example: 60 })
  @IsInt()
  @Min(1)
  @Max(480)
  daily_cap_minutes!: number;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ example: 'strategy' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  category?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  icon_url?: string;

  @ApiPropertyOptional({ example: 'https://play.google.com/store/apps/details?id=...' })
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  store_url?: string;

  @ApiPropertyOptional({ enum: ['growdeck', 'spawntap', 'custom'], default: 'custom' })
  @IsOptional()
  @IsIn(['growdeck', 'spawntap', 'custom'])
  source?: 'growdeck' | 'spawntap' | 'custom';

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  sort_order?: number;
}

export class UpdatePlaytimeConfigDto extends PartialType(
  OmitType(CreatePlaytimeConfigDto, ['package_name'] as const),
) {}

export class ListPlaytimeConfigQueryDto extends BasePaginationParams {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(50)
  category?: string;
}

export class ListPlaytimeSessionsQueryDto extends BasePaginationParams {
  @ApiPropertyOptional({ description: 'false = rejected sessions (fraud review)' })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  validated?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  user_id?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(ANDROID_PACKAGE_REGEX)
  package_name?: string;
}

export class CreateGameDto {
  @ApiPropertyOptional({ default: 'gamezop' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  provider_id?: string;

  @ApiProperty({ example: 'SkQ3cQ' })
  @IsString()
  @MaxLength(120)
  external_game_id!: string;

  @ApiProperty({ example: 'Stack Tower' })
  @IsString()
  @MaxLength(120)
  title!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  thumbnail_url?: string;

  @ApiProperty({ example: 'https://www.gamezop.com/g/SkQ3cQ' })
  @IsUrl({ protocols: ['https'], require_protocol: true })
  game_url!: string;

  @ApiPropertyOptional({ example: 'arcade' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  category?: string;

  @ApiPropertyOptional({
    description: 'Overrides game_rules.coins_per_minute',
    minimum: 1,
    maximum: 100,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  coins_per_minute?: number;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  sort_order?: number;
}

export class UpdateGameDto extends PartialType(
  OmitType(CreateGameDto, ['provider_id', 'external_game_id'] as const),
) {}

export class ListGamesAdminQueryDto extends BasePaginationParams {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  active?: boolean;
}
