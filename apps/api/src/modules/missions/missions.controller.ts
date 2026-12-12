import {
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
import { MissionsService } from './missions.service';

@ApiTags('engagement')
@ApiBearerAuth()
@Controller('v1/missions')
export class MissionsController {
  constructor(private readonly missionsService: MissionsService) {}

  @Get()
  @ApiOperation({
    summary: 'List paginated active missions and claim status for current NPT period',
  })
  list(@CurrentUser() user: AuthenticatedUser, @Query() pageMeta: BasePaginationParams) {
    return this.missionsService.listForUser(user.id, pageMeta);
  }

  @Post(':id/claim')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Claim reward for a completed mission' })
  claim(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) missionId: string) {
    return this.missionsService.claimMission(user.id, missionId);
  }
}
