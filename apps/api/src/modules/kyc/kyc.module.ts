import { Module } from '@nestjs/common';
import { KycController } from './kyc.controller';
import { KycService } from './kyc.service';
import { smsSenderProvider } from './sms/sms.sender';

@Module({
  controllers: [KycController],
  providers: [KycService, smsSenderProvider],
  exports: [KycService],
})
export class KycModule {}
