import { Module } from '@nestjs/common';
import { AdRewardsController } from './ad-rewards.controller';
import { AdRewardsService } from './ad-rewards.service';

@Module({
  controllers: [AdRewardsController],
  providers: [AdRewardsService],
})
export class AdRewardsModule {}
