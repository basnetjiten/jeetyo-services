import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class ConfirmBonusChanceDto {
  @ApiProperty({ description: 'The nonce from POST /v1/chances/:game/start.' })
  @IsUUID()
  nonce!: string;

  @ApiPropertyOptional({ description: 'Mediation network that served the ad, if known.' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  ad_network?: string;
}
