import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser, Idempotent } from '@app/common';
import { CreateStoreOrderDto, ListMyOrdersQueryDto, ListStoreItemsQueryDto } from './store.dto';
import { StoreService } from './store.service';

@ApiTags('store')
@ApiBearerAuth()
@Controller('v1/store')
export class StoreController {
  constructor(private readonly storeService: StoreService) {}

  @Get('items')
  @ApiOperation({ summary: 'Active store items (with required_fields for the order form)' })
  items(@Query() q: ListStoreItemsQueryDto) {
    return this.storeService.listItems(q.category);
  }

  @Post('orders')
  @Idempotent()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Retries return the same order',
  })
  @ApiOperation({
    summary: 'Place an order — coins are debited immediately (also: Edge Function /store-order)',
  })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateStoreOrderDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.storeService.createOrder(user.id, dto, idempotencyKey);
  }

  @Get('orders')
  @ApiOperation({ summary: 'My orders, newest first' })
  orders(@CurrentUser() user: AuthenticatedUser, @Query() q: ListMyOrdersQueryDto) {
    return this.storeService.listMyOrders(user.id, q, q.status);
  }

  @Get('orders/:id')
  @ApiOperation({
    summary: 'One of my orders (includes fulfillment_ref / voucher code once fulfilled)',
  })
  order(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.storeService.getMyOrder(user.id, id);
  }
}
