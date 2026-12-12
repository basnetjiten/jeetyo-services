import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class RecordAdRewardClaimDto {
  @ApiProperty({
    description: 'The nonce the app sent to AdMob as SSV custom_data (`nonce:<uuid>`) for this ad.',
    example: '0b6a3c1e-5d0e-4c9b-9a51-2f0f8f3a7c11',
  })
  @IsUUID()
  nonce!: string;

  @ApiPropertyOptional({ description: 'Mediation network that served the ad, if known.', example: 'AdMob' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  ad_network?: string;
}
