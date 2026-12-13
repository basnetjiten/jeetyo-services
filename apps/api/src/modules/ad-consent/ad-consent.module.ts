import { Module } from '@nestjs/common';
import { AdConsentController } from './ad-consent.controller';
import { AdConsentService } from './ad-consent.service';

@Module({
  controllers: [AdConsentController],
  providers: [AdConsentService],
})
export class AdConsentModule {}
