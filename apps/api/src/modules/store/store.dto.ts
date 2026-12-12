import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsObject, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { BasePaginationParams } from '@app/common';

export const STORE_CATEGORIES = ['game_topup', 'mobile_topup', 'gift_card', 'voucher'] as const;
export const STORE_ORDER_STATUSES = [
  'pending',
  'processing',
  'fulfilled',
  'failed',
  'refunded',
] as const;

export class ListStoreItemsQueryDto {
  @ApiPropertyOptional({ enum: STORE_CATEGORIES })
  @IsOptional()
  @IsIn(STORE_CATEGORIES as unknown as string[])
  category?: (typeof STORE_CATEGORIES)[number];
}

export class ListMyOrdersQueryDto extends BasePaginationParams {
  @ApiPropertyOptional({ enum: STORE_ORDER_STATUSES })
  @IsOptional()
  @IsIn(STORE_ORDER_STATUSES as unknown as string[])
  status?: (typeof STORE_ORDER_STATUSES)[number];
}

export class CreateStoreOrderDto {
  @ApiProperty()
  @IsUUID()
  item_id!: string;

  @ApiPropertyOptional({ default: 1, minimum: 1, maximum: 20 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  quantity?: number;

  @ApiPropertyOptional({
    description: 'Values for the item’s required_fields',
    example: { player_tag: '123456789', server_id: '2201' },
  })
  @IsOptional()
  @IsObject()
  fields?: Record<string, string>;
}
