import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { BasePaginationParams } from '@app/common';

export class ListGamesQueryDto extends BasePaginationParams {
  @ApiPropertyOptional({ example: 'arcade' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  category?: string;
}

export class StartGameSessionDto {
  @ApiPropertyOptional({ description: 'In-app classic game code (GET /v1/games/builtin).', example: 'sudoku' })
  @ValidateIf((o: StartGameSessionDto) => !o.game_id)
  @IsString()
  @Matches(/^[a-z0-9_]{2,40}$/)
  game_code?: string;

  @ApiPropertyOptional({ description: 'Catalog game id (Fun Zone).' })
  @ValidateIf((o: StartGameSessionDto) => !o.game_code)
  @IsUUID()
  game_id?: string;
}

export class EndGameSessionDto {
  @ApiProperty({ description: 'Seconds actually played (server bounds it by wall-clock time).', example: 95 })
  @IsInt()
  @Min(0)
  @Max(86400)
  duration_seconds!: number;

  @ApiPropertyOptional({ description: 'Ads shown during the session (Fun Zone).', example: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  ad_impressions?: number;
}
