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
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Audited, AuthenticatedUser, CurrentUser, Public, Roles } from '@app/common';
import { ComplianceService } from './compliance.service';
import { LEGAL_DOCUMENTS, LegalDocKey, legalDocument } from './legal-content';

@ApiTags('compliance')
@Controller('v1')
export class ComplianceController {
  constructor(private readonly compliance: ComplianceService) {}

  @ApiBearerAuth()
  @Post('account-delete-request')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request account deletion (7-day grace period, cancellable)' })
  requestDeletion(@CurrentUser() user: AuthenticatedUser) {
    return this.compliance.requestDeletion(user.id);
  }

  @ApiBearerAuth()
  @Post('account-delete-cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel a pending deletion during the grace period' })
  cancelDeletion(@CurrentUser() user: AuthenticatedUser) {
    return this.compliance.cancelDeletion(user.id);
  }

  @ApiBearerAuth()
  @Post('account-delete-confirm')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 3_600_000 } })
  @ApiOperation({
    summary:
      'Confirm deletion after the grace period: anonymize profile, delete KYC docs + devices, zero wallet (ledger kept, anonymized)',
  })
  confirmDeletion(@CurrentUser() user: AuthenticatedUser) {
    return this.compliance.confirmDeletion(user.id);
  }

  @ApiBearerAuth()
  @Get('user-data-export')
  @Throttle({ default: { limit: 3, ttl: 3_600_000 } })
  @ApiOperation({ summary: 'Download all data we hold about me (JSON)' })
  exportData(@CurrentUser() user: AuthenticatedUser) {
    return this.compliance.exportData(user.id);
  }

  @Public()
  @Get('legal/:doc')
  @ApiQuery({ name: 'locale', required: false, enum: ['en', 'ne'] })
  @ApiOperation({ summary: 'Privacy policy / terms of service (markdown, versioned)' })
  legal(@Param('doc') doc: string, @Query('locale') locale?: string) {
    return legalDocument(doc as LegalDocKey, locale === 'ne' ? 'ne' : 'en');
  }

  @Public()
  @Get('legal')
  @ApiOperation({ summary: 'Current legal document versions' })
  legalIndex() {
    return Object.values(LEGAL_DOCUMENTS).map(({ key, version, title_en, title_ne }) => ({
      key,
      version,
      title_en,
      title_ne,
    }));
  }
}

@ApiTags('admin')
@ApiBearerAuth()
@Roles('admin', 'super_admin')
@Controller('v1/admin')
export class AdminComplianceController {
  constructor(private readonly compliance: ComplianceService) {}

  @Post('users/:id/delete')
  @HttpCode(HttpStatus.OK)
  @Audited('account.force_delete', 'user')
  @ApiOperation({
    summary: 'Delete a user now (legal/erasure request). Ledger is kept, anonymized.',
  })
  forceDelete(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.compliance.forceDeletion(actor.id, id);
  }

  @Get('users/:id/data-export')
  @Audited('account.data_export', 'user')
  @ApiOperation({ summary: 'Export a user’s data (subject access request)' })
  exportUser(@Param('id', ParseUUIDPipe) id: string) {
    return this.compliance.exportData(id);
  }
}
