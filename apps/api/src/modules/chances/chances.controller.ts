import { Body, Controller, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser } from '@app/common';
import { BONUS_CHANCE_GAMES } from '@app/data-access';
import { ConfirmBonusChanceDto } from './chances.dto';
import { ChancesService } from './chances.service';

@ApiTags('chances')
@ApiBearerAuth()
@Controller('v1/chances')
export class ChancesController {
  constructor(private readonly chancesService: ChancesService) {}

  @Post(':game/start')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'game', enum: BONUS_CHANCE_GAMES })
  @ApiOperation({
    summary: 'Start earning one extra play today: returns a nonce for the rewarded ad (SSV custom_data `chance:<nonce>`).',
  })
  start(@CurrentUser() user: AuthenticatedUser, @Param('game') game: string) {
    return this.chancesService.start(user.id, game);
  }

  @Post(':game/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'game', enum: BONUS_CHANCE_GAMES })
  @ApiOperation({
    summary: 'Report the chance ad finished. The verified SSV postback grants the play; returns granted or awaiting_verification.',
  })
  confirm(@CurrentUser() user: AuthenticatedUser, @Param('game') game: string, @Body() dto: ConfirmBonusChanceDto) {
    return this.chancesService.confirm(user.id, game, dto);
  }
}
