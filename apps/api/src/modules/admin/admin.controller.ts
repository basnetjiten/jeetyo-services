import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  Audited,
  AuthenticatedUser,
  BasePaginationParams,
  CurrentUser,
  Idempotent,
  Roles,
} from '@app/common';
import { AdminService } from './admin.service';
import { AdjustBalanceDto } from './dto/admin.dto';
import { CreateProviderDto, UpdateProviderDto, TestPostbackDto } from './dto/provider-admin.dto';
import { BroadcastNotificationDto } from '../notifications/dto/notification.dto';

@ApiTags('admin')
@ApiBearerAuth()
@Roles('admin', 'super_admin')
@Controller('v1/admin')
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  @Get('dashboard')
  @ApiOperation({ summary: 'Get admin dashboard counts' })
  getDashboard() {
    return this.adminService.getDashboardStats();
  }

  @Get('users')
  @ApiQuery({ name: 'status', required: false })
  @ApiOperation({ summary: 'List paginated users with wallet balances' })
  listUsers(@Query() pageMeta: BasePaginationParams, @Query('status') status?: string) {
    return this.adminService.listUsers(pageMeta, status);
  }

  @Post('users/:id/suspend')
  @HttpCode(HttpStatus.OK)
  @Audited('user.suspend', 'user')
  @ApiOperation({ summary: 'Suspend a user account' })
  suspendUser(@Param('id', ParseUUIDPipe) id: string) {
    return this.adminService.suspendUser(id);
  }

  @Post('users/:id/ban')
  @HttpCode(HttpStatus.OK)
  @Audited('user.ban', 'user')
  @ApiOperation({ summary: 'Permanently ban a user account' })
  banUser(@Param('id', ParseUUIDPipe) id: string) {
    return this.adminService.banUser(id);
  }

  @Post('users/:id/adjust-balance')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @Audited('wallet.adjust_balance', 'wallet')
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Manually credit or debit user wallet balance (audited)' })
  adjustBalance(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) userId: string,
    @Body() dto: AdjustBalanceDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.adminService.adjustBalance(actor.id, userId, dto, idempotencyKey);
  }

  @Get('withdrawals')
  @ApiQuery({ name: 'status', required: false })
  @ApiOperation({ summary: 'List paginated withdrawal queue' })
  listWithdrawals(@Query() pageMeta: BasePaginationParams, @Query('status') status?: string) {
    return this.adminService.listWithdrawals(pageMeta, status);
  }

  @Get('postbacks')
  @ApiOperation({ summary: 'List paginated offerwall/ad postbacks' })
  listPostbacks(@Query() pageMeta: BasePaginationParams) {
    return this.adminService.listPostbacks(pageMeta);
  }

  @Get('audit')
  @ApiOperation({ summary: 'List paginated admin audit trail' })
  listAuditLogs(@Query() pageMeta: BasePaginationParams) {
    return this.adminService.listAuditLogs(pageMeta);
  }

  // Provider CMS Endpoints
  @Get('providers')
  @ApiOperation({
    summary: 'List all providers with stats (enabled, offers count, today clicks/conversions)',
  })
  listProviders() {
    return this.adminService.listProviders();
  }

  @Post('providers')
  @HttpCode(HttpStatus.CREATED)
  @Audited('provider.create', 'provider')
  @ApiOperation({ summary: 'Create a new provider' })
  createProvider(@Body() dto: CreateProviderDto) {
    return this.adminService.createProvider(dto);
  }

  @Put('providers/:id')
  @Post('providers/:id') // legacy alias, kept for existing admin clients
  @HttpCode(HttpStatus.OK)
  @Audited('provider.update', 'provider')
  @ApiOperation({ summary: 'Update provider configuration' })
  updateProvider(@Param('id', ParseUUIDPipe) providerId: string, @Body() dto: UpdateProviderDto) {
    return this.adminService.updateProvider(providerId, dto);
  }

  @Post('providers/:id/test-postback')
  @HttpCode(HttpStatus.OK)
  @Audited('provider.test_postback', 'provider')
  @ApiOperation({ summary: 'Send test postback to verify integration (loopback)' })
  testProviderPostback(
    @Param('id', ParseUUIDPipe) providerId: string,
    @Body() dto: TestPostbackDto,
  ) {
    return this.adminService.testProviderPostback(providerId, dto);
  }

  @Post('notifications/broadcast')
  @HttpCode(HttpStatus.OK)
  @Audited('notification.broadcast', 'notification')
  @ApiOperation({
    summary: 'Broadcast a new_offer / promo / system notification to all active users',
  })
  broadcastNotification(@Body() dto: BroadcastNotificationDto) {
    return this.adminService.broadcastNotification(dto);
  }
}
