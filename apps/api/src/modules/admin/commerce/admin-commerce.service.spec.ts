import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AdminCommerceService, assertValidPrizePool } from './admin-commerce.service';
import { CreateQuestDto, CreateStoreItemDto, StoreOrderActionDto } from './commerce.dto';

describe('AdminCommerceService', () => {
  const storeRepo = {
    listAllItems: jest.fn(),
    createItem: jest.fn(),
    updateItem: jest.fn(),
    listOrders: jest.fn(),
    findOrder: jest.fn(),
    orderAction: jest.fn(),
  };
  const leaderboardRepo = {
    listAll: jest.fn(),
    createBoard: jest.fn(),
    updateBoard: jest.fn(),
    recalculate: jest.fn(),
    close: jest.fn(),
    rollover: jest.fn(),
  };
  const questRepo = { listAll: jest.fn(), createQuest: jest.fn(), updateQuest: jest.fn() };
  let service: AdminCommerceService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AdminCommerceService(storeRepo as any, leaderboardRepo as any, questRepo as any);
  });

  it('order actions go through the SQL state machine with the acting admin', async () => {
    await service.orderAction('admin-1', 'o1', { action: 'refund', reason: 'wrong id' });
    expect(storeRepo.orderAction).toHaveBeenCalledWith({
      orderId: 'o1',
      action: 'refund',
      actorId: 'admin-1',
      fulfillmentRef: undefined,
      reason: 'wrong id',
      notes: undefined,
    });
  });

  it('fulfilment queue defaults to pending, oldest first (admin view)', async () => {
    await service.listOrders({} as any);
    expect(storeRepo.listOrders).toHaveBeenCalledWith(
      { limit: 20, skip: 0 },
      { status: 'pending' },
      true,
    );
  });

  it('rejects overlapping prize tiers and boards without an end', () => {
    expect(() =>
      assertValidPrizePool([
        { rank_from: 1, rank_to: 3, coins: 100 },
        { rank_from: 3, rank_to: 5, coins: 50 },
      ]),
    ).toThrow();
    expect(() => assertValidPrizePool([{ rank_from: 2, rank_to: 1, coins: 1 }])).toThrow();
    expect(() =>
      assertValidPrizePool([
        { rank_from: 4, rank_to: 10, coins: 10 },
        { rank_from: 1, rank_to: 3, coins: 100 },
      ]),
    ).not.toThrow();
    expect(() =>
      service.createLeaderboard({
        name_en: 'X',
        period: 'weekly',
        metric: 'coins_earned',
        starts_at: '2026-12-01T00:00:00+05:45',
      }),
    ).toThrow();
  });

  it('deactivations are soft', async () => {
    await service.deactivateItem('i1');
    await service.deactivateQuest('q1');
    expect(storeRepo.updateItem).toHaveBeenCalledWith('i1', { active: false });
    expect(questRepo.updateQuest).toHaveBeenCalledWith('q1', { active: false });
  });

  describe('DTO validation', () => {
    const errorsOf = (cls: any, obj: object) =>
      validateSync(plainToInstance(cls, obj)).map((e) => e.property);

    it('quest steps must use mission types', () => {
      expect(
        errorsOf(CreateQuestDto, {
          title_en: 'Q',
          reward_coins: 10,
          steps: [{ type: 'fly', target: 1 }],
        }),
      ).toContain('steps');
      expect(
        errorsOf(CreateQuestDto, {
          title_en: 'Q',
          reward_coins: 10,
          steps: [{ type: 'spin', target: 3 }],
        }),
      ).toEqual([]);
    });

    it('store items validate category, price and required field keys', () => {
      expect(
        errorsOf(CreateStoreItemDto, {
          category: 'crypto',
          title_en: 'X',
          coins_price: 0,
          required_fields: [{ key: 'Bad Key' }],
        }),
      ).toEqual(expect.arrayContaining(['category', 'coins_price', 'required_fields']));
    });

    it('order action must be one of the four verbs', () => {
      expect(errorsOf(StoreOrderActionDto, { action: 'delete' })).toContain('action');
    });
  });
});
