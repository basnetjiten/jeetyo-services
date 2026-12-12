import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedUser, BasePaginationParams, CurrentUser } from '@app/common';
import { ProvidersService } from './providers.service';

@ApiTags('earning')
@ApiBearerAuth()
@Controller('v1')
export class ProvidersController {
  constructor(private readonly providersService: ProvidersService) {}

  @Get('providers')
  @ApiOperation({ summary: 'List enabled offerwall and earning providers (public config only)' })
  listProviders() {
    return this.providersService.listEnabledProviders();
  }

  @Get('offers')
  @ApiOperation({ summary: 'List paginated active offers filtered by provider, type, or country' })
  @ApiQuery({ name: 'provider_id', required: false, description: 'Filter by provider code' })
  @ApiQuery({
    name: 'type',
    required: false,
    enum: ['cpi', 'cpe', 'cpl', 'cpa', 'survey', 'video'],
  })
  @ApiQuery({ name: 'country', required: false, example: 'NP' })
  @ApiQuery({ name: 'limit', required: false, example: 20 })
  @ApiQuery({ name: 'skip', required: false, example: 0 })
  async listOffers(
    @Query() pageMeta: BasePaginationParams,
    @Query('provider_id') providerId?: string,
    @Query('type') type?: string,
    @Query('country') country = 'NP',
    @Res() res?: Response,
  ) {
    const result = await this.providersService.listOffers(pageMeta, {
      provider: providerId,
      country,
      type,
    });

    // Set cache header: 5 minutes
    if (res) {
      res.setHeader('Cache-Control', 'public, max-age=300');
    }

    return result;
  }

  @Post('offers/:id/click')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record an offer click and generate tracked launch URL' })
  async clickOffer(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) offerId: string,
    @Req() req: Request,
  ) {
    return this.providersService.clickOffer(user.id, offerId, req.ip, req.header('user-agent'));
  }
}
