import { Module } from '@nestjs/common';
import { AdminComplianceController, ComplianceController } from './compliance.controller';
import { ComplianceService } from './compliance.service';

@Module({
  controllers: [ComplianceController, AdminComplianceController],
  providers: [ComplianceService],
})
export class ComplianceModule {}
