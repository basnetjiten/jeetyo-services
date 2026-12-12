import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsString, Matches, Max, Min } from 'class-validator';

export class BetDto {
  @ApiProperty({ example: 10, description: 'Coins to play with; must be one of the bet options' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  bet!: number;
}

export class CupPickDto {
  @ApiProperty({ example: 1, description: 'Cup position, 0 = left … 2 = right' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(2)
  cup!: number;
}

export class TttStakeDto {
  @ApiProperty({ example: 10, description: 'Stake each player pays; one of the stake options' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  stake!: number;
}

export class TttJoinCodeDto {
  @ApiProperty({ example: 'A1B2C3' })
  @IsString()
  @Matches(/^[0-9A-Fa-f]{6}$/, { message: 'code must be 6 characters' })
  code!: string;
}

export class TttMoveDto {
  @ApiProperty({ example: 4, description: 'Square 0–8, row by row from the top left' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(8)
  cell!: number;

  @ApiProperty({ example: 0, description: 'move_count the client saw; stale moves are rejected' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(9)
  move_no!: number;
}
