import { Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser, Idempotent } from '@app/common';
import { QuestsService } from './quests.service';

@ApiTags('quests')
@ApiBearerAuth()
@Controller('v1/quests')
export class QuestsController {
  constructor(private readonly quests: QuestsService) {}

  @Get()
  @ApiOperation({ summary: 'Active quest chains with step progress' })
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.quests.list(user.id);
  }

  @Post(':id/claim')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Claim a completed quest chain (also: Edge Function /quest-claim)' })
  claim(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.quests.claim(user.id, id);
  }
}
