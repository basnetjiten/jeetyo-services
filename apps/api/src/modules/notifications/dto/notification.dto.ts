import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';

const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

export class RegisterPushTokenDto {
  @ApiProperty({ description: 'FCM registration token' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  token!: string;

  @ApiProperty({ enum: ['android', 'ios', 'web'] })
  @IsIn(['android', 'ios', 'web'])
  platform!: 'android' | 'ios' | 'web';

  @ApiPropertyOptional({ description: 'Same device hash sent to /device-register' })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  device_id_hash?: string;
}

export class UnregisterPushTokenDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  token!: string;
}

export class UpdateNotificationPreferencesDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() checkin_reminder?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() streak_warning?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() withdrawal_update?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() new_offer?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() mission_complete?: boolean;
  @ApiPropertyOptional({ description: 'Referral join + commission' })
  @IsOptional()
  @IsBoolean()
  referral?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() promo?: boolean;

  @ApiPropertyOptional({
    example: '22:00',
    nullable: true,
    description: 'Asia/Kathmandu local time. null (with end null) disables quiet hours.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Matches(TIME_REGEX, { message: 'quiet_hours_start must be HH:mm' })
  quiet_hours_start?: string | null;

  @ApiPropertyOptional({ example: '07:00', nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Matches(TIME_REGEX, { message: 'quiet_hours_end must be HH:mm' })
  quiet_hours_end?: string | null;
}

export class ListNotificationsQueryDto {
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  unread_only?: boolean;
}

export class BroadcastNotificationDto {
  @ApiProperty({ enum: ['new_offer', 'promo', 'system'] })
  @IsIn(['new_offer', 'promo', 'system'])
  type!: 'new_offer' | 'promo' | 'system';

  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(120) title_en!: string;
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(500) body_en!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) title_ne?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) body_ne?: string;

  @ApiPropertyOptional({ example: { screen: 'offers', offer_id: '...' } })
  @IsOptional()
  @IsObject()
  data?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'Stable key to make the broadcast idempotent (resending is a no-op)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  broadcast_key?: string;
}
