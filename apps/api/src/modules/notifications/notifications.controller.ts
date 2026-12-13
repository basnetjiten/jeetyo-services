import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  MessageEvent,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Sse,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Observable } from 'rxjs';
import { AuthenticatedUser, BasePaginationParams, CurrentUser, SkipEnvelope } from '@app/common';
import {
  ListNotificationsQueryDto,
  RegisterPushTokenDto,
  UnregisterPushTokenDto,
  UpdateNotificationPreferencesDto,
} from './dto/notification.dto';
import { NotificationsService } from './notifications.service';

@ApiTags('notifications')
@ApiBearerAuth()
@Controller('v1/notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get()
  @ApiOperation({ summary: 'List in-app notifications (localized), newest first' })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() pageMeta: BasePaginationParams,
    @Query() query: ListNotificationsQueryDto,
  ) {
    return this.notificationsService.list(user.id, user.locale, pageMeta, query.unread_only);
  }

  @Sse('stream')
  @SkipEnvelope()
  @ApiOperation({ summary: 'Server-Sent Events: each new notification (localized) as it arrives' })
  stream(@CurrentUser() user: AuthenticatedUser): Observable<MessageEvent> {
    return this.notificationsService.stream(user.id, user.locale);
  }

  @Post('read-all')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark all notifications as read' })
  markAllRead(@CurrentUser() user: AuthenticatedUser) {
    return this.notificationsService.markAllRead(user.id);
  }

  @Post(':id/read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark one notification as read' })
  markRead(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.notificationsService.markRead(user.id, user.locale, id);
  }

  @Post('register')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Register (or refresh) this device FCM push token' })
  register(@CurrentUser() user: AuthenticatedUser, @Body() dto: RegisterPushTokenDto) {
    return this.notificationsService.registerPushToken(user.id, dto);
  }

  @Post('unregister')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Deactivate a push token (call on logout)' })
  unregister(@CurrentUser() user: AuthenticatedUser, @Body() dto: UnregisterPushTokenDto) {
    return this.notificationsService.unregisterPushToken(user.id, dto.token);
  }

  @Get('preferences')
  @ApiOperation({ summary: 'Get notification preferences and quiet hours (Asia/Kathmandu)' })
  getPreferences(@CurrentUser() user: AuthenticatedUser) {
    return this.notificationsService.getPreferences(user.id);
  }

  @Post('preferences')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update notification preferences (partial)' })
  updatePreferences(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateNotificationPreferencesDto,
  ) {
    return this.notificationsService.updatePreferences(user.id, dto);
  }
}
