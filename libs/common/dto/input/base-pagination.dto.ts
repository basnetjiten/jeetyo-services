import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsPositive, IsString, Max, Min } from 'class-validator';
import { Order } from '@app/data-access/repository/pagination.enum';

/**
 * Shared REST query pagination DTO.
 */
export class BasePaginationParams {
  @ApiPropertyOptional({ default: '' })
  @IsOptional()
  @IsString()
  searchText?: string = '';

  @ApiPropertyOptional({ default: 'created_at' })
  @IsOptional()
  @IsString()
  orderBy?: string = 'created_at';

  @ApiPropertyOptional({ enum: [Order.ASC, Order.DESC], default: Order.DESC })
  @IsOptional()
  @IsIn([Order.ASC, Order.DESC])
  order?: string = Order.DESC;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsPositive()
  @IsInt()
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({ default: 0, minimum: 0 })
  @IsOptional()
  @Type(() => Number)
  @Min(0)
  @IsInt()
  skip?: number = 0;
}
