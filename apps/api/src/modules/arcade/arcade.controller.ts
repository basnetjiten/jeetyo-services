import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser, Idempotent, Public } from '@app/common';
import { BetDto, CupPickDto } from './arcade.dto';
import { ArcadeService } from './arcade.service';

@ApiTags('arcade')
@ApiBearerAuth()
@Controller('v1')
export class ArcadeController {
  constructor(private readonly arcade: ArcadeService) {}

  // ── Scratch Card ──────────────────────────────────────────────────────────
  @Get('scratch')
  @ApiOperation({ summary: 'Scratch card price, daily limit and cards left today' })
  scratchState(@CurrentUser() user: AuthenticatedUser) {
    return this.arcade.scratchState(user.id);
  }

  @Public()
  @Get('scratch/odds')
  @ApiOperation({
    summary: 'Published scratch card odds: every prize, its weight and exact chance (public)',
  })
  scratchOdds() {
    return this.arcade.scratchOdds();
  }

  @Post('scratch/buy')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({
    summary: 'Pay the card cost and draw a card (server RNG); returns the 3×3 grid to reveal',
  })
  buyScratch(@CurrentUser() user: AuthenticatedUser) {
    return this.arcade.buyScratch(user.id);
  }

  // ── Mega Slots ────────────────────────────────────────────────────────────
  @Get('slots')
  @ApiOperation({ summary: 'Mega Slots bet options, paytable and spins left today' })
  slotsState(@CurrentUser() user: AuthenticatedUser) {
    return this.arcade.slotsState(user.id);
  }

  @Public()
  @Get('slots/odds')
  @ApiOperation({ summary: 'Published Mega Slots odds and expected return (public)' })
  slotsOdds() {
    return this.arcade.slotsOdds();
  }

  @Post('slots/spin')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Free spin (server RNG); returns the 5×3 reels to land on. Earns the fixed play reward, held until its rewarded ad is watched' })
  spinSlots(@CurrentUser() user: AuthenticatedUser, @Body() dto: BetDto) {
    return this.arcade.spinSlots(user.id, dto.bet ?? 0);
  }

  // ── Three Cups ────────────────────────────────────────────────────────────
  @Get('cups')
  @ApiOperation({ summary: 'Three Cups bet options, multiplier ladder and games left today' })
  cupsState(@CurrentUser() user: AuthenticatedUser) {
    return this.arcade.cupsState(user.id);
  }

  @Post('cups/start')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Start a free game and get round 1 (start cup + shuffle to animate). Earns the fixed play reward, held until its rewarded ad is watched' })
  startCups(@CurrentUser() user: AuthenticatedUser, @Body() dto: BetDto) {
    return this.arcade.startCups(user.id, dto.bet ?? 0);
  }

  @Post('cups/:id/pick')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Pick the cup hiding the golden pearl' })
  pickCup(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CupPickDto,
  ) {
    return this.arcade.pickCup(user.id, id, dto.cup);
  }

  @Post('cups/:id/next')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Risk the banked win on the next, faster round' })
  nextCups(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.arcade.nextCupsRound(user.id, id);
  }

  @Post('cups/:id/cashout')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Collect bet × multiplier of the last cleared round' })
  cashOutCups(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.arcade.cashOutCups(user.id, id);
  }
}
