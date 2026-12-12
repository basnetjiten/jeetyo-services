import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { DataAccessModule } from '@app/data-access';
import { FcmModule } from '@app/fcm';
import { SupabaseModule } from '@app/supabase';
import { configValidationSchema } from '@api/config/config.schema';
import { JobsService } from './jobs.service';
import { OpsService } from './ops.service';
import { PushDispatcherService } from './push-dispatcher.service';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['./apps/api/.env', '.env'],
      ignoreEnvFile: !!process.env.SUPABASE_URL && !!process.env.SUPABASE_SERVICE_ROLE_KEY,
      validationSchema: configValidationSchema,
    }),
    ScheduleModule.forRoot(),
    SupabaseModule,
    DataAccessModule,
    FcmModule,
  ],
  providers: [JobsService, PushDispatcherService, OpsService],
})
export class CronModule {}
