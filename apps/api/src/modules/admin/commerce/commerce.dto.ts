import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { BasePaginationParams } from '@app/common';
import { STORE_CATEGORIES, STORE_ORDER_STATUSES } from '../../store/store.dto';

const toBool = ({ value }: { value: unknown }) =>
  value === undefined || value === '' ? undefined : value === true || value === 'true';

/** Mirrors public.mission_type_enum — quest steps must use these. */
export const QUEST_STEP_TYPES = [
  'watch_ads',
  'complete_survey',
  'complete_offer',
  'playtime_minutes',
  'play_games',
  'checkin_streak',
  'refer_friend',
  'watch_video',
  'spend_coins',
  'spin',
] as const;
export const LEADERBOARD_PERIODS = ['daily', 'weekly', 'monthly', 'all_time'] as const;
export const LEADERBOARD_METRICS = [
  'coins_earned',
  'referrals',
  'checkin_streak',
  'missions_completed',
  'playtime_minutes',
] as const;

// ── Store ─────────────────────────────────────────────────────────────────────
export class RequiredFieldDto {
  @ApiProperty({ example: 'player_tag' })
  @Matches(/^[a-z][a-z0-9_]{0,39}$/)
  key!: string;

  @ApiPropertyOptional({ example: 'Player ID' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  label_en?: string;

  @ApiPropertyOptional({ example: 'प्लेयर आईडी' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  label_ne?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  required?: boolean;

  @ApiPropertyOptional({
    example: '^[0-9]{6,14}$',
    description: 'POSIX regex the value must match',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  pattern?: string;
}

export class CreateStoreItemDto {
  @ApiProperty({ enum: STORE_CATEGORIES })
  @IsIn(STORE_CATEGORIES as unknown as string[])
  category!: (typeof STORE_CATEGORIES)[number];

  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(120) title_en!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) title_ne?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) description_en?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) description_ne?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  image_url?: string;

  @ApiProperty({ example: 13000 }) @IsInt() @Min(1) @Max(10_000_000) coins_price!: number;
  @ApiPropertyOptional({ example: 130 }) @IsOptional() @IsNumber() @Min(0) npr_value?: number;

  @ApiPropertyOptional({ default: 'manual', example: 'codashop' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  provider?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) external_sku?: string;

  @ApiPropertyOptional({ type: [RequiredFieldDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => RequiredFieldDto)
  required_fields?: RequiredFieldDto[];

  @ApiPropertyOptional({ default: 5 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  max_quantity?: number;
  @ApiPropertyOptional({ default: true }) @IsOptional() @IsBoolean() active?: boolean;
  @ApiPropertyOptional({ default: 0 }) @IsOptional() @IsInt() @Min(0) sort_order?: number;
}

export class UpdateStoreItemDto extends PartialType(CreateStoreItemDto) {}

export class ListStoreItemsAdminQueryDto extends BasePaginationParams {
  @ApiPropertyOptional() @IsOptional() @Transform(toBool) @IsBoolean() active?: boolean;
  @ApiPropertyOptional({ enum: STORE_CATEGORIES })
  @IsOptional()
  @IsIn(STORE_CATEGORIES as unknown as string[])
  category?: (typeof STORE_CATEGORIES)[number];
}

export class ListStoreOrdersAdminQueryDto extends BasePaginationParams {
  @ApiPropertyOptional({ enum: STORE_ORDER_STATUSES, default: 'pending' })
  @IsOptional()
  @IsIn(STORE_ORDER_STATUSES as unknown as string[])
  status?: (typeof STORE_ORDER_STATUSES)[number];
}

export class StoreOrderActionDto {
  @ApiProperty({ enum: ['process', 'fulfill', 'fail', 'refund'] })
  @IsIn(['process', 'fulfill', 'fail', 'refund'])
  action!: 'process' | 'fulfill' | 'fail' | 'refund';

  @ApiPropertyOptional({ description: 'Required for fulfill (vendor tx id / voucher code)' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  fulfillment_ref?: string;

  @ApiPropertyOptional({ description: 'Required for fail and refund' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

// ── Leaderboards ──────────────────────────────────────────────────────────────
export class PrizeTierDto {
  @ApiProperty() @IsInt() @Min(1) rank_from!: number;
  @ApiProperty() @IsInt() @Min(1) rank_to!: number;
  @ApiProperty() @IsInt() @Min(1) @Max(1_000_000) coins!: number;
}

export class CreateLeaderboardDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(120) name_en!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) name_ne?: string;

  @ApiProperty({ enum: LEADERBOARD_PERIODS })
  @IsIn(LEADERBOARD_PERIODS as unknown as string[])
  period!: (typeof LEADERBOARD_PERIODS)[number];

  @ApiProperty({ enum: LEADERBOARD_METRICS })
  @IsIn(LEADERBOARD_METRICS as unknown as string[])
  metric!: (typeof LEADERBOARD_METRICS)[number];

  @ApiProperty({ example: '2026-12-01T00:00:00+05:45' }) @IsDateString() starts_at!: string;
  @ApiPropertyOptional({ example: '2026-12-08T00:00:00+05:45' })
  @IsOptional()
  @IsDateString()
  ends_at?: string;

  @ApiPropertyOptional({ type: [PrizeTierDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => PrizeTierDto)
  prize_pool?: PrizeTierDto[];
}

export class UpdateLeaderboardDto extends PartialType(
  OmitType(CreateLeaderboardDto, ['period', 'metric', 'starts_at'] as const),
) {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

export class ListLeaderboardsAdminQueryDto extends BasePaginationParams {
  @ApiPropertyOptional({ enum: LEADERBOARD_PERIODS })
  @IsOptional()
  @IsIn(LEADERBOARD_PERIODS as unknown as string[])
  period?: (typeof LEADERBOARD_PERIODS)[number];

  @ApiPropertyOptional({ description: 'true = open boards only, false = closed only' })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  open?: boolean;
}

// ── Quests ────────────────────────────────────────────────────────────────────
export class QuestStepDto {
  @ApiProperty({ enum: QUEST_STEP_TYPES })
  @IsIn(QUEST_STEP_TYPES as unknown as string[])
  type!: (typeof QUEST_STEP_TYPES)[number];

  @ApiProperty({ example: 3 }) @IsInt() @Min(1) @Max(1_000_000) target!: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) title_en?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) title_ne?: string;
}

export class CreateQuestDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(120) title_en!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) title_ne?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) description_en?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) description_ne?: string;

  @ApiProperty({ type: [QuestStepDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => QuestStepDto)
  steps!: QuestStepDto[];

  @ApiProperty({ example: 300 }) @IsInt() @Min(1) @Max(1_000_000) reward_coins!: number;
  @ApiPropertyOptional({ default: true }) @IsOptional() @IsBoolean() active?: boolean;
  @ApiPropertyOptional({ example: '2026-12-01' }) @IsOptional() @IsDateString() start_date?: string;
  @ApiPropertyOptional({ example: '2026-12-31' }) @IsOptional() @IsDateString() end_date?: string;
  @ApiPropertyOptional({ default: 0 }) @IsOptional() @IsInt() @Min(0) sort_order?: number;
}

export class UpdateQuestDto extends PartialType(CreateQuestDto) {}

export class ListQuestsAdminQueryDto extends BasePaginationParams {
  @ApiPropertyOptional() @IsOptional() @Transform(toBool) @IsBoolean() active?: boolean;
}
