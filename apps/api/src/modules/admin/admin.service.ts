import { Injectable } from '@nestjs/common';
import { BasePaginationParams } from '@app/common';
import {
  AdminRepository,
  NotificationsRepository,
  UsersRepository,
  WalletRepository,
  WithdrawalsRepository,
} from '@app/data-access';
import { AdjustBalanceDto } from './dto/admin.dto';
import { CreateProviderDto, UpdateProviderDto, TestPostbackDto } from './dto/provider-admin.dto';
import { BroadcastNotificationDto } from '../notifications/dto/notification.dto';

@Injectable()
export class AdminService {
  constructor(
    private readonly adminRepo: AdminRepository,
    private readonly usersRepo: UsersRepository,
    private readonly walletRepo: WalletRepository,
    private readonly withdrawalsRepo: WithdrawalsRepository,
    private readonly notificationsRepo: NotificationsRepository,
  ) {}

  private toPaginationOptions(pageMeta: BasePaginationParams) {
    return {
      limit: pageMeta.limit ?? 20,
      skip: pageMeta.skip ?? 0,
      orderBy: pageMeta.orderBy,
      order: pageMeta.order,
      searchText: pageMeta.searchText,
    };
  }

  getDashboardStats() {
    return this.adminRepo.getDashboardStats();
  }

  listUsers(pageMeta: BasePaginationParams, status?: string) {
    return this.adminRepo.listUsers(this.toPaginationOptions(pageMeta), status);
  }

  suspendUser(id: string) {
    return this.usersRepo.updateProfile(id, { status: 'suspended' });
  }

  banUser(id: string) {
    return this.usersRepo.updateProfile(id, { status: 'banned' });
  }

  adjustBalance(actorId: string, userId: string, dto: AdjustBalanceDto, idempotencyKey?: string) {
    const payload = {
      userId,
      amount: dto.amount,
      source: 'admin_adjustment',
      idempotencyKey,
      description: dto.reason,
      metadata: { actor_id: actorId },
    };

    return dto.type === 'credit' ? this.walletRepo.credit(payload) : this.walletRepo.debit(payload);
  }

  listWithdrawals(pageMeta: BasePaginationParams, status?: string) {
    return this.adminRepo.listWithdrawals(this.toPaginationOptions(pageMeta), status);
  }

  listPostbacks(pageMeta: BasePaginationParams) {
    return this.adminRepo.listPostbacks(this.toPaginationOptions(pageMeta));
  }

  listAuditLogs(pageMeta: BasePaginationParams) {
    return this.adminRepo.listAuditLogs(this.toPaginationOptions(pageMeta));
  }

  // Provider admin methods
  listProviders() {
    return this.adminRepo.listProvidersAdmin();
  }

  createProvider(dto: CreateProviderDto) {
    return this.adminRepo.createProvider({
      code: dto.code,
      name: dto.name,
      type: dto.type,
      secret_key: dto.secret_key,
      ip_allowlist: dto.ip_allowlist,
      config: dto.config,
    });
  }

  updateProvider(providerId: string, dto: UpdateProviderDto) {
    return this.adminRepo.updateProvider(providerId, {
      name: dto.name,
      is_enabled: dto.is_enabled,
      secret_key: dto.secret_key,
      ip_allowlist: dto.ip_allowlist,
      config: dto.config,
    });
  }

  testProviderPostback(providerId: string, dto: TestPostbackDto) {
    return this.adminRepo.testProviderPostback(providerId, {
      user_id: dto.user_id,
      payout_coins: dto.payout_coins,
      offer_id: dto.offer_id,
    });
  }

  /** Fan out an in-app (+push) notification to all active users. */
  async broadcastNotification(dto: BroadcastNotificationDto) {
    const recipients = await this.notificationsRepo.broadcast({
      type: dto.type,
      titleEn: dto.title_en,
      bodyEn: dto.body_en,
      titleNe: dto.title_ne,
      bodyNe: dto.body_ne,
      data: dto.data,
      broadcastKey: dto.broadcast_key,
    });
    return { recipients };
  }
}
