import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, BasePaginationParams, CurrentUser, Idempotent } from '@app/common';
import { TttJoinCodeDto, TttMoveDto, TttStakeDto } from './arcade.dto';
import { TicTacToeService } from './tic-tac-toe.service';

@ApiTags('arcade')
@ApiBearerAuth()
@Controller('v1/ttt')
export class TicTacToeController {
  constructor(private readonly ttt: TicTacToeService) {}

  @Get()
  @ApiOperation({ summary: 'Stake options, turn timer and my open match (to resume)' })
  state(@CurrentUser() user: AuthenticatedUser) {
    return this.ttt.state(user.id);
  }

  @Post('quick-match')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({
    summary: 'Join the oldest waiting free match, or open one',
  })
  quickMatch(@CurrentUser() user: AuthenticatedUser, @Body() dto: TttStakeDto) {
    return this.ttt.quickMatch(user.id, dto.stake ?? 0);
  }

  @Post('private')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Open a free match a friend joins with the invite code' })
  createPrivate(@CurrentUser() user: AuthenticatedUser, @Body() dto: TttStakeDto) {
    return this.ttt.createPrivate(user.id, dto.stake ?? 0);
  }

  @Post('join')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: "Pay the match's stake and join a friend's match by invite code" })
  joinByCode(@CurrentUser() user: AuthenticatedUser, @Body() dto: TttJoinCodeDto) {
    return this.ttt.joinByCode(user.id, dto.code);
  }

  @Get('matches')
  @ApiOperation({ summary: 'My finished and cancelled matches, newest first' })
  history(@CurrentUser() user: AuthenticatedUser, @Query() pageMeta: BasePaginationParams) {
    return this.ttt.history(user.id, pageMeta);
  }

  @Get('matches/:id')
  @ApiOperation({ summary: 'Match state (also settles a missed turn deadline)' })
  get(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.ttt.get(user.id, id);
  }

  @Sse('matches/:id/stream')
  @SkipEnvelope()
  @ApiOperation({ summary: 'Server-Sent Events: the match each time it changes (opponent moves, result)' })
  stream(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Observable<MessageEvent> {
    return this.ttt.stream(user.id, id);
  }

  @Post('matches/:id/move')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Place my mark; the server checks turn, square and result' })
  move(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TttMoveDto,
  ) {
    return this.ttt.move(user.id, id, dto.cell, dto.move_no);
  }

  @Post('matches/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel my waiting match and get the stake back' })
  cancel(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.ttt.cancel(user.id, id);
  }

  @Post('matches/:id/forfeit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resign: the opponent wins the pot' })
  forfeit(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.ttt.forfeit(user.id, id);
  }
}
