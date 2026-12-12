import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { LeaderboardRepository, QuestRepository, StoreRepository } from '@app/data-access';
import {
  CreateLeaderboardDto,
  CreateQuestDto,
  CreateStoreItemDto,
  ListLeaderboardsAdminQueryDto,
  ListQuestsAdminQueryDto,
  ListStoreItemsAdminQueryDto,
  ListStoreOrdersAdminQueryDto,
  PrizeTierDto,
  StoreOrderActionDto,
  UpdateLeaderboardDto,
  UpdateQuestDto,
  UpdateStoreItemDto,
} from './commerce.dto';

/** Prize tiers must be ordered, non-overlapping rank ranges. */
export function assertValidPrizePool(pool: PrizeTierDto[] | undefined): void {
  let lastTo = 0;
  for (const t of [...(pool ?? [])].sort((a, b) => a.rank_from - b.rank_from)) {
    if (t.rank_to < t.rank_from || t.rank_from <= lastTo) {
      throw new AppException(
        ErrorCode.VALIDATION_ERROR,
        'prize_pool rank ranges must not overlap.',
      );
    }
    lastTo = t.rank_to;
  }
}

@Injectable()
export class AdminCommerceService {
  constructor(
    private readonly storeRepo: StoreRepository,
    private readonly leaderboardRepo: LeaderboardRepository,
    private readonly questRepo: QuestRepository,
  ) {}

  private page(q: {
    limit?: number;
    skip?: number;
    searchText?: string;
    orderBy?: string;
    order?: string;
  }) {
    const orderBy = !q.orderBy || q.orderBy === 'created_at' ? undefined : q.orderBy;
    return {
      limit: q.limit ?? 20,
      skip: q.skip ?? 0,
      searchText: q.searchText,
      orderBy,
      order: q.order,
    };
  }

  // ── Store ───────────────────────────────────────────────────────────────────
  listItems(q: ListStoreItemsAdminQueryDto) {
    return this.storeRepo.listAllItems(this.page(q), { active: q.active, category: q.category });
  }

  createItem(dto: CreateStoreItemDto) {
    return this.storeRepo.createItem({ provider: 'manual', ...dto } as any);
  }

  updateItem(id: string, dto: UpdateStoreItemDto) {
    return this.storeRepo.updateItem(id, dto as any);
  }

  deactivateItem(id: string) {
    return this.storeRepo.updateItem(id, { active: false });
  }

  listOrders(q: ListStoreOrdersAdminQueryDto) {
    return this.storeRepo.listOrders(
      { limit: q.limit ?? 20, skip: q.skip ?? 0 },
      { status: q.status ?? 'pending' },
      true,
    );
  }

  getOrder(id: string) {
    return this.storeRepo.findOrder(id);
  }

  /** fail/refund always refund the coins; audit row is written in SQL. */
  orderAction(actorId: string, id: string, dto: StoreOrderActionDto) {
    return this.storeRepo.orderAction({
      orderId: id,
      action: dto.action,
      actorId,
      fulfillmentRef: dto.fulfillment_ref,
      reason: dto.reason,
      notes: dto.notes,
    });
  }

  // ── Leaderboards ────────────────────────────────────────────────────────────
  listLeaderboards(q: ListLeaderboardsAdminQueryDto) {
    return this.leaderboardRepo.listAll(this.page(q), { period: q.period, open: q.open });
  }

  createLeaderboard(dto: CreateLeaderboardDto) {
    assertValidPrizePool(dto.prize_pool);
    if (dto.period !== 'all_time' && !dto.ends_at) {
      throw new AppException(
        ErrorCode.VALIDATION_ERROR,
        'ends_at is required for non all-time boards.',
      );
    }
    return this.leaderboardRepo.createBoard({ ...dto, prize_pool: dto.prize_pool ?? [] } as any);
  }

  updateLeaderboard(id: string, dto: UpdateLeaderboardDto) {
    assertValidPrizePool(dto.prize_pool);
    return this.leaderboardRepo.updateBoard(id, dto as any);
  }

  recalculate(id?: string) {
    return this.leaderboardRepo.recalculate(id);
  }

  closeLeaderboard(id: string) {
    return this.leaderboardRepo.close(id);
  }

  rollover() {
    return this.leaderboardRepo.rollover();
  }

  // ── Quests ──────────────────────────────────────────────────────────────────
  listQuests(q: ListQuestsAdminQueryDto) {
    return this.questRepo.listAll(this.page(q), q.active);
  }

  createQuest(dto: CreateQuestDto) {
    return this.questRepo.createQuest(dto as any);
  }

  updateQuest(id: string, dto: UpdateQuestDto) {
    return this.questRepo.updateQuest(id, dto as any);
  }

  deactivateQuest(id: string) {
    return this.questRepo.updateQuest(id, { active: false });
  }
}
