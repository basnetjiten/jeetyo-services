import { Global, Module } from '@nestjs/common';
import { AccountRepository } from './account';
import { AdRewardClaimsRepository } from './ad-reward';
import { ArcadeRepository } from './arcade';
import { BonusChancesRepository } from './bonus-chance';
import { AdConsentsRepository } from './ad-consent';
import { AdminRepository, AuditLogRepository, PostbackEventRepository } from './admin';
import { CheckinRepository } from './checkin';
import { FraudRepository } from './fraud';
import { GamesRepository } from './game';
import { LeaderboardRepository } from './leaderboard';
import { DataAccessService } from './data-access.service';
import { KycRepository } from './kyc';
import { MissionsRepository } from './mission';
import { NotificationsRepository } from './notification';
import { OpsRepository } from './ops';
import { OtpRequestRepository } from './otp-request';
import { PlaytimeRepository } from './playtime';
import { QuestRepository } from './quest';
import { StoreRepository } from './store';
import { OffersRepository, ProvidersRepository } from './provider';
import { ReferralsRepository } from './referral';
import { PendingRewardsRepository } from './reward-claim';
import { SpinRepository } from './spin';
import { UsersRepository, UserTokenRepository } from './user';
import { LedgerRepository, WalletRepository } from './wallet';
import { WithdrawalsRepository } from './withdrawal';

const REPOSITORIES = [
  DataAccessService,
  AdRewardClaimsRepository,
  PendingRewardsRepository,
  BonusChancesRepository,
  AdConsentsRepository,
  UsersRepository,
  UserTokenRepository,
  OtpRequestRepository,
  LedgerRepository,
  WalletRepository,
  CheckinRepository,
  SpinRepository,
  MissionsRepository,
  OffersRepository,
  ProvidersRepository,
  KycRepository,
  WithdrawalsRepository,
  PostbackEventRepository,
  AuditLogRepository,
  AdminRepository,
  ReferralsRepository,
  NotificationsRepository,
  FraudRepository,
  PlaytimeRepository,
  GamesRepository,
  StoreRepository,
  LeaderboardRepository,
  QuestRepository,
  AccountRepository,
  OpsRepository,
  ArcadeRepository,
];

@Global()
@Module({
  providers: REPOSITORIES,
  exports: REPOSITORIES,
})
export class DataAccessModule {}
