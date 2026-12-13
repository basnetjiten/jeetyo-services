import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import {
  AllExceptionsFilter,
  FieldCryptoModule,
  AuditInterceptor,
  IdempotencyInterceptor,
  JwtAuthGuard,
  RequestIdMiddleware,
  ResponseEnvelopeInterceptor,
  RolesGuard,
} from '@app/common';
import { DataAccessModule } from '@app/data-access';
import { EmailModule } from '@app/email';
import { SupabaseModule } from '@app/supabase';
import { LoggerModule, RequestLoggerMiddleware } from '@app/winston-logger';
import { AdRewardsModule } from './modules/ad-rewards/ad-rewards.module';
import { RewardsModule } from './modules/rewards/rewards.module';
import { ChancesModule } from './modules/chances/chances.module';
import { AdConsentModule } from './modules/ad-consent/ad-consent.module';
import { AdminModule } from './modules/admin/admin.module';
import { ArcadeModule } from './modules/arcade/arcade.module';
import { AuthModule } from './modules/auth/auth.module';
import { CheckinModule } from './modules/checkin/checkin.module';
import { ComplianceModule } from './modules/compliance/compliance.module';
import { GamesModule } from './modules/games/games.module';
import { HealthModule } from './modules/health/health.module';
import { KycModule } from './modules/kyc/kyc.module';
import { LeaderboardsModule } from './modules/leaderboards/leaderboards.module';
import { MissionsModule } from './modules/missions/missions.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { PlaytimeModule } from './modules/playtime/playtime.module';
import { QuestsModule } from './modules/quests/quests.module';
import { ProvidersModule } from './modules/providers/providers.module';
import { ReferralsModule } from './modules/referrals/referrals.module';
import { SpinModule } from './modules/spin/spin.module';
import { StoreModule } from './modules/store/store.module';
import { UsersModule } from './modules/users/users.module';
import { WalletModule } from './modules/wallet/wallet.module';
import { WebhooksModule } from './modules/webhooks/webhooks.module';
import { WithdrawalsModule } from './modules/withdrawals/withdrawals.module';
import { ConfigProvider } from './providers/config.provider';

@Module({
  imports: [
    ThrottlerModule.forRoot([
      {
        ttl: 60_000,
        limit: 120,
      },
    ]),
    ConfigProvider,
    LoggerModule,
    EmailModule.forRoot(),
    SupabaseModule,
    DataAccessModule,
    FieldCryptoModule,
    HealthModule,
    AuthModule,
    UsersModule,
    WalletModule,
    CheckinModule,
    AdRewardsModule,
    RewardsModule,
    ChancesModule,
    AdConsentModule,
    SpinModule,
    MissionsModule,
    ProvidersModule,
    WebhooksModule,
    KycModule,
    WithdrawalsModule,
    PlaytimeModule,
    GamesModule,
    ArcadeModule,
    StoreModule,
    LeaderboardsModule,
    QuestsModule,
    ComplianceModule,
    ReferralsModule,
    NotificationsModule,
    AdminModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
    { provide: APP_INTERCEPTOR, useClass: ResponseEnvelopeInterceptor },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestIdMiddleware, RequestLoggerMiddleware).forRoutes('*');
  }
}
