import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Audited, Roles } from '@app/common';
import { AdminEngagementService } from './admin-engagement.service';
import {
  CreateGameDto,
  CreatePlaytimeConfigDto,
  ListGamesAdminQueryDto,
  ListPlaytimeConfigQueryDto,
  ListPlaytimeSessionsQueryDto,
  UpdateGameDto,
  UpdatePlaytimeConfigDto,
} from './engagement.dto';

/** PlayTime + Games CMS. Route param is named `id` so the audit log records the resource. */
@ApiTags('admin')
@ApiBearerAuth()
@Roles('admin', 'super_admin')
@Controller('v1/admin')
export class AdminEngagementController {
  constructor(private readonly engagement: AdminEngagementService) {}

  // ── PlayTime config ─────────────────────────────────────────────────────────
  @Get('playtime-config')
  @ApiOperation({ summary: 'List PlayTime eligible apps' })
  listPlaytimeConfig(@Query() q: ListPlaytimeConfigQueryDto) {
    return this.engagement.listPlaytimeConfig(q);
  }

  @Post('playtime-config')
  @Audited('playtime_config.create', 'playtime_config')
  @ApiOperation({ summary: 'Add a PlayTime eligible app' })
  createPlaytimeConfig(@Body() dto: CreatePlaytimeConfigDto) {
    return this.engagement.createPlaytimeConfig(dto);
  }

  @Patch('playtime-config/:id')
  @Audited('playtime_config.update', 'playtime_config')
  @ApiParam({ name: 'id', description: 'Android package name', example: 'com.king.candycrushsaga' })
  @ApiOperation({ summary: 'Update rate / cap / enabled for a package' })
  updatePlaytimeConfig(@Param('id') packageName: string, @Body() dto: UpdatePlaytimeConfigDto) {
    return this.engagement.updatePlaytimeConfig(packageName, dto);
  }

  @Delete('playtime-config/:id')
  @Audited('playtime_config.disable', 'playtime_config')
  @ApiParam({ name: 'id', description: 'Android package name' })
  @ApiOperation({ summary: 'Disable a package (soft delete; history is kept)' })
  disablePlaytimeConfig(@Param('id') packageName: string) {
    return this.engagement.disablePlaytimeConfig(packageName);
  }

  @Get('playtime/sessions')
  @ApiOperation({ summary: 'PlayTime sessions (validated=false for rejected/fraud review)' })
  listPlaytimeSessions(@Query() q: ListPlaytimeSessionsQueryDto) {
    return this.engagement.listPlaytimeSessions(q);
  }

  // ── Games catalog ───────────────────────────────────────────────────────────
  @Get('games')
  @ApiOperation({ summary: 'List games catalog (all, or filter active)' })
  listGames(@Query() q: ListGamesAdminQueryDto) {
    return this.engagement.listGames(q);
  }

  @Post('games')
  @Audited('game.create', 'game')
  @ApiOperation({ summary: 'Add a game (Gamezop or other provider)' })
  createGame(@Body() dto: CreateGameDto) {
    return this.engagement.createGame(dto);
  }

  @Patch('games/:id')
  @Audited('game.update', 'game')
  @ApiOperation({ summary: 'Update a game' })
  updateGame(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateGameDto) {
    return this.engagement.updateGame(id, dto);
  }

  @Delete('games/:id')
  @Audited('game.deactivate', 'game')
  @ApiOperation({ summary: 'Deactivate a game (soft delete)' })
  deactivateGame(@Param('id', ParseUUIDPipe) id: string) {
    return this.engagement.deactivateGame(id);
  }
}
