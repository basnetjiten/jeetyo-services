import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import {
  AD_PERSONALIZATION_CHOICES,
  CONSENT_PLATFORMS,
  TRACKING_CHOICES,
  type AdPersonalizationChoice,
  type ConsentPlatform,
  type TrackingChoice,
} from '@app/data-access';

export class SaveAdConsentDto {
  @ApiProperty({
    enum: AD_PERSONALIZATION_CHOICES,
    description: 'Personalised ads from Google AdMob and its mediation partners (Unity Ads, LevelPlay, …)',
  })
  @IsIn(AD_PERSONALIZATION_CHOICES as unknown as string[])
  ads_personalization!: AdPersonalizationChoice;

  @ApiProperty({
    enum: TRACKING_CHOICES,
    description: 'App tracking: the iOS App Tracking Transparency result, or the in-app choice on Android',
  })
  @IsIn(TRACKING_CHOICES as unknown as string[])
  tracking!: TrackingChoice;

  @ApiProperty({ example: 1, description: 'Version of the consent text the user saw' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  consent_version!: number;

  @ApiPropertyOptional({ enum: CONSENT_PLATFORMS, default: 'other' })
  @IsOptional()
  @IsIn(CONSENT_PLATFORMS as unknown as string[])
  platform?: ConsentPlatform;

  @ApiPropertyOptional({ example: '1.4.0+42' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  app_version?: string;
}
