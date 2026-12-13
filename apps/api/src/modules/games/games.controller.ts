import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, BasePaginationParams, CurrentUser } from '@app/common';
import { EndGameSessionDto, ListGamesQueryDto, StartGameSessionDto } from './games.dto';
import { GamesService } from './games.service';

@ApiTags('games')
@ApiBearerAuth()
@Controller('v1')
export class GamesController {
  constructor(private readonly gamesService: GamesService) {}

  @Get('games')
  @ApiOperation({ summary: 'Active game catalog, sorted by sort_order (iOS + Android)' })
  list(@Query() query: ListGamesQueryDto) {
    return this.gamesService.listActive(query, query.category);
  }

  @Get('games/builtin')
  @ApiOperation({ summary: 'In-app classic games and their catalog ids (for game-session-start)' })
  builtin() {
    return this.gamesService.listBuiltin();
  }

  @Get('games/sessions')
  @ApiOperation({ summary: 'My game session history' })
  sessions(@CurrentUser() user: AuthenticatedUser, @Query() pageMeta: BasePaginationParams) {
    return this.gamesService.listGameSessions(user.id, pageMeta);
  }

  @Post('games/sessions')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start a game session (in-app classic game by code, or catalog game by id)' })
  startSession(@CurrentUser() user: AuthenticatedUser, @Body() dto: StartGameSessionDto) {
    return this.gamesService.startSession(user.id, dto);
  }

  @Post('games/sessions/:id/end')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'End a game session. Coins are held: claim pending_reward via POST /v1/rewards/:id/claim + ad.',
  })
  endSession(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EndGameSessionDto,
  ) {
    return this.gamesService.endSession(user.id, id, dto.duration_seconds, dto.ad_impressions ?? 0);
  }

  @Get('videos/sessions')
  @ApiOperation({ summary: 'My rewarded video session history' })
  videoSessions(@CurrentUser() user: AuthenticatedUser, @Query() pageMeta: BasePaginationParams) {
    return this.gamesService.listVideoSessions(user.id, pageMeta);
  }
}
