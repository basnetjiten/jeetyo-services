import { Module } from '@nestjs/common';
import { ChancesController } from './chances.controller';
import { ChancesService } from './chances.service';

@Module({
  controllers: [ChancesController],
  providers: [ChancesService],
})
export class ChancesModule {}
