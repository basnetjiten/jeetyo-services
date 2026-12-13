import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, BasePaginationParams, CurrentUser } from '@app/common';
import { PlaytimeSyncDto } from './playtime.dto';
import { PlaytimeService } from './playtime.service';

@ApiTags('playtime')
@ApiBearerAuth()
@Controller('v1/playtime')
export class PlaytimeController {
  constructor(private readonly playtimeService: PlaytimeService) {}

  @Get('summary')
  @ApiOperation({ summary: 'Eligible apps + today’s minutes/coins (Android PlayTime)' })
  summary(@CurrentUser() user: AuthenticatedUser) {
    return this.playtimeService.summary(user.id);
  }

  @Get('sessions')
  @ApiOperation({ summary: 'My PlayTime sessions (accepted and rejected, with reasons)' })
  sessions(@CurrentUser() user: AuthenticatedUser, @Query() pageMeta: BasePaginationParams) {
    return this.playtimeService.listSessions(user.id, pageMeta);
  }

  @Post('sync')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Upload Android PlayTime sessions; the server validates each one and credits coins',
  })
  sync(@CurrentUser() user: AuthenticatedUser, @Body() dto: PlaytimeSyncDto) {
    return this.playtimeService.sync(user.id, dto);
  }
}
