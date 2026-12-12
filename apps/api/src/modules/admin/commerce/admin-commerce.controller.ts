import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Audited, AuthenticatedUser, CurrentUser, Roles } from '@app/common';
import { AdminCommerceService } from './admin-commerce.service';
import {
  CreateLeaderboardDto,
  CreateQuestDto,
  CreateStoreItemDto,
  ListLeaderboardsAdminQueryDto,
  ListQuestsAdminQueryDto,
  ListStoreItemsAdminQueryDto,
  ListStoreOrdersAdminQueryDto,
  StoreOrderActionDto,
  UpdateLeaderboardDto,
  UpdateQuestDto,
  UpdateStoreItemDto,
} from './commerce.dto';

/** Store, leaderboards and quests CMS. */
@ApiTags('admin')
@ApiBearerAuth()
@Roles('admin', 'super_admin')
@Controller('v1/admin')
export class AdminCommerceController {
  constructor(private readonly commerce: AdminCommerceService) {}

  // ── Store items ─────────────────────────────────────────────────────────────
  @Get('store/items')
  @ApiOperation({ summary: 'List store items' })
  listItems(@Query() q: ListStoreItemsAdminQueryDto) {
    return this.commerce.listItems(q);
  }

  @Post('store/items')
  @Audited('store_item.create', 'store_item')
  @ApiOperation({ summary: 'Create a store item' })
  createItem(@Body() dto: CreateStoreItemDto) {
    return this.commerce.createItem(dto);
  }

  @Patch('store/items/:id')
  @Audited('store_item.update', 'store_item')
  @ApiOperation({ summary: 'Update a store item' })
  updateItem(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateStoreItemDto) {
    return this.commerce.updateItem(id, dto);
  }

  @Delete('store/items/:id')
  @Audited('store_item.deactivate', 'store_item')
  @ApiOperation({ summary: 'Deactivate a store item (orders keep their snapshot)' })
  deactivateItem(@Param('id', ParseUUIDPipe) id: string) {
    return this.commerce.deactivateItem(id);
  }

  // ── Store orders ────────────────────────────────────────────────────────────
  @Get('store/orders')
  @ApiOperation({ summary: 'Fulfilment queue (oldest first; default status=pending)' })
  listOrders(@Query() q: ListStoreOrdersAdminQueryDto) {
    return this.commerce.listOrders(q);
  }

  @Get('store/orders/:id')
  @ApiOperation({ summary: 'Order detail with user' })
  getOrder(@Param('id', ParseUUIDPipe) id: string) {
    return this.commerce.getOrder(id);
  }

  // Audited in SQL (rpc_store_order_action writes before/after state) — no @Audited here.
  @Post('store/orders/:id/action')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'process | fulfill (needs fulfillment_ref) | fail / refund (need reason; coins refunded)',
  })
  orderAction(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StoreOrderActionDto,
  ) {
    return this.commerce.orderAction(actor.id, id, dto);
  }

  // ── Leaderboards ────────────────────────────────────────────────────────────
  @Get('leaderboards')
  @ApiOperation({ summary: 'List leaderboards' })
  listLeaderboards(@Query() q: ListLeaderboardsAdminQueryDto) {
    return this.commerce.listLeaderboards(q);
  }

  @Post('leaderboards')
  @Audited('leaderboard.create', 'leaderboard')
  @ApiOperation({
    summary: 'Create an ad-hoc board (recurring boards come from app_config.leaderboard_templates)',
  })
  createLeaderboard(@Body() dto: CreateLeaderboardDto) {
    return this.commerce.createLeaderboard(dto);
  }

  @Patch('leaderboards/:id')
  @Audited('leaderboard.update', 'leaderboard')
  @ApiOperation({ summary: 'Update an open board (name, prize pool, end, active)' })
  updateLeaderboard(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateLeaderboardDto) {
    return this.commerce.updateLeaderboard(id, dto);
  }

  @Post('leaderboards/:id/recalculate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Recalculate scores now (cron does this hourly)' })
  recalculate(@Param('id', ParseUUIDPipe) id: string) {
    return this.commerce.recalculate(id);
  }

  @Post('leaderboards/:id/close')
  @HttpCode(HttpStatus.OK)
  @Audited('leaderboard.close', 'leaderboard')
  @ApiOperation({ summary: 'Close now and pay prizes (idempotent)' })
  close(@Param('id', ParseUUIDPipe) id: string) {
    return this.commerce.closeLeaderboard(id);
  }

  @Post('leaderboards/rollover')
  @HttpCode(HttpStatus.OK)
  @Audited('leaderboard.rollover', 'leaderboard')
  @ApiOperation({
    summary: 'Run the rollover now: close expired boards, pay prizes, open current boards',
  })
  rollover() {
    return this.commerce.rollover();
  }

  // ── Quests ──────────────────────────────────────────────────────────────────
  @Get('quests')
  @ApiOperation({ summary: 'List quest chains' })
  listQuests(@Query() q: ListQuestsAdminQueryDto) {
    return this.commerce.listQuests(q);
  }

  @Post('quests')
  @Audited('quest.create', 'quest')
  @ApiOperation({ summary: 'Create a quest chain (steps use mission types)' })
  createQuest(@Body() dto: CreateQuestDto) {
    return this.commerce.createQuest(dto);
  }

  @Patch('quests/:id')
  @Audited('quest.update', 'quest')
  @ApiOperation({ summary: 'Update a quest chain' })
  updateQuest(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateQuestDto) {
    return this.commerce.updateQuest(id, dto);
  }

  @Delete('quests/:id')
  @Audited('quest.deactivate', 'quest')
  @ApiOperation({ summary: 'Deactivate a quest chain' })
  deactivateQuest(@Param('id', ParseUUIDPipe) id: string) {
    return this.commerce.deactivateQuest(id);
  }
}
