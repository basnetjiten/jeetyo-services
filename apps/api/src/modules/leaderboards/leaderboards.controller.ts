import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser } from '@app/common';
import { LeaderboardsService } from './leaderboards.service';

@ApiTags('leaderboards')
@ApiBearerAuth()
@Controller('v1/leaderboards')
export class LeaderboardsController {
  constructor(private readonly leaderboards: LeaderboardsService) {}

  @Get()
  @ApiOperation({ summary: 'Open leaderboards with prize pools' })
  list() {
    return this.leaderboards.listOpen();
  }

  @Get(':id')
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiOperation({ summary: 'Top players (first name only) and my rank' })
  view(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('limit') limit?: string,
  ) {
    return this.leaderboards.view(id, user.id, limit ? Number(limit) || undefined : undefined);
  }
}
