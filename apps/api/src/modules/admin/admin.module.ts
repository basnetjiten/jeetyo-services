import { Module } from '@nestjs/common';
import { KycModule } from '../kyc/kyc.module';
import { ProvidersModule } from '../providers/providers.module';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { AdminCommerceController } from './commerce/admin-commerce.controller';
import { AdminCommerceService } from './commerce/admin-commerce.service';
import { AdminEngagementController } from './engagement/admin-engagement.controller';
import { AdminEngagementService } from './engagement/admin-engagement.service';
import { AdminPayoutsController } from './payouts/admin-payouts.controller';
import { AdminPayoutsService } from './payouts/admin-payouts.service';

@Module({
  imports: [ProvidersModule, KycModule],
  controllers: [
    AdminController,
    AdminPayoutsController,
    AdminEngagementController,
    AdminCommerceController,
  ],
  providers: [AdminService, AdminPayoutsService, AdminEngagementService, AdminCommerceService],
  exports: [AdminService],
})
export class AdminModule {}
