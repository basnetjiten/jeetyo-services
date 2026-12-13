import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export const PLAYTIME_SOURCES = ['growdeck', 'spawntap', 'custom'] as const;
export const MAX_PLAYTIME_SESSIONS = 50;

export class PlaytimeSessionInputDto {
  @ApiProperty({ example: 'com.example.game' })
  @IsString()
  @MaxLength(255)
  package_name!: string;

  @ApiProperty({ example: 12 })
  @IsInt()
  @Min(0)
  minutes!: number;

  @ApiProperty()
  @IsISO8601()
  started_at!: string;

  @ApiProperty()
  @IsISO8601()
  ended_at!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  interaction_count?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  idle_minutes?: number;
}

export class PlaytimeDeviceDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  device_id_hash?: string;

  @ApiPropertyOptional({ example: 'android' })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  platform?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  is_emulator?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  is_rooted?: boolean;
}

export class PlaytimeSyncDto {
  @ApiPropertyOptional({ enum: PLAYTIME_SOURCES, default: 'custom' })
  @IsOptional()
  @IsIn(PLAYTIME_SOURCES)
  source?: (typeof PLAYTIME_SOURCES)[number];

  @ApiPropertyOptional({ type: PlaytimeDeviceDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => PlaytimeDeviceDto)
  device?: PlaytimeDeviceDto;

  @ApiProperty({ type: [PlaytimeSessionInputDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_PLAYTIME_SESSIONS)
  @ValidateNested({ each: true })
  @Type(() => PlaytimeSessionInputDto)
  sessions!: PlaytimeSessionInputDto[];
}
