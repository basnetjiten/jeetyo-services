import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser, CurrentUser } from '@app/common';
import { SaveAdConsentDto } from './ad-consent.dto';
import { AdConsentService } from './ad-consent.service';

@ApiTags('privacy')
@ApiBearerAuth()
@Controller('v1/me/ad-consent')
export class AdConsentController {
  constructor(private readonly service: AdConsentService) {}

  @Get()
  @ApiOperation({ summary: 'My ads & tracking choice; `decided: false` until the user has answered' })
  get(@CurrentUser() user: AuthenticatedUser) {
    return this.service.get(user.id);
  }

  @Put()
  @ApiOperation({ summary: 'Save my ads & tracking choice (logged for the consent record)' })
  save(@CurrentUser() user: AuthenticatedUser, @Body() dto: SaveAdConsentDto) {
    return this.service.save(user.id, dto);
  }
}
