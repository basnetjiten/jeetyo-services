import { AdminService } from './admin.service';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';

describe('AdminService', () => {
  const adminRepo = {
    getDashboardStats: jest.fn(),
    listUsers: jest.fn(),
    listWithdrawals: jest.fn(),
    listKycQueue: jest.fn(),
    verifyKyc: jest.fn(),
    listPostbacks: jest.fn(),
    listAuditLogs: jest.fn(),
    listProvidersAdmin: jest.fn(),
    createProvider: jest.fn(),
    updateProvider: jest.fn(),
    testProviderPostback: jest.fn(),
  };
  const usersRepo = {
    updateProfile: jest.fn(),
  };
  const walletRepo = {
    credit: jest.fn(),
    debit: jest.fn(),
  };
  const withdrawalsRepo = {
    transition: jest.fn(),
  };

  const notificationsRepo = { broadcast: jest.fn() };
  let service: AdminService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AdminService(
      adminRepo as any,
      usersRepo as any,
      walletRepo as any,
      withdrawalsRepo as any,
      notificationsRepo as any,
    );
  });

  describe('listProviders', () => {
    it('returns providers with stats', async () => {
      const mockProviders = [
        {
          id: 'prov-1',
          code: 'cpx',
          name: 'CPX Research',
          type: 'survey',
          is_enabled: false,
          config: { rev_share_bps: 3000 },
          offers_count: 5,
          clicks_today: 120,
          conversions_today: 15,
          created_at: '2026-01-01T00:00:00Z',
        },
        {
          id: 'prov-2',
          code: 'timewall',
          name: 'Timewall',
          type: 'offerwall',
          is_enabled: false,
          config: { rev_share_bps: 2500 },
          offers_count: 5,
          clicks_today: 80,
          conversions_today: 10,
          created_at: '2026-01-01T00:00:00Z',
        },
      ];
      adminRepo.listProvidersAdmin.mockResolvedValue(mockProviders);

      const result = await service.listProviders();

      expect(result).toEqual(mockProviders);
      expect(adminRepo.listProvidersAdmin).toHaveBeenCalled();
    });
  });

  describe('createProvider', () => {
    it('creates provider with given config', async () => {
      const mockProvider = {
        id: 'new-prov-id',
        code: 'new_provider',
        name: 'New Provider',
        type: 'offerwall',
        is_enabled: false,
        config: { rev_share_bps: 3000 },
        created_at: '2026-11-28T10:00:00Z',
      };
      adminRepo.createProvider.mockResolvedValue(mockProvider);

      const result = await service.createProvider({
        code: 'new_provider',
        name: 'New Provider',
        type: 'offerwall',
        secret_key: 'secret',
        ip_allowlist: ['127.0.0.1'],
        config: { rev_share_bps: 3000 },
      });

      expect(result).toEqual(mockProvider);
      expect(adminRepo.createProvider).toHaveBeenCalledWith({
        code: 'new_provider',
        name: 'New Provider',
        type: 'offerwall',
        secret_key: 'secret',
        ip_allowlist: ['127.0.0.1'],
        config: { rev_share_bps: 3000 },
      });
    });
  });

  describe('updateProvider', () => {
    it('updates provider fields', async () => {
      const mockProvider = {
        id: 'prov-1',
        code: 'cpx',
        name: 'CPX Research Updated',
        type: 'survey',
        is_enabled: true,
        config: { rev_share_bps: 3500 },
        updated_at: '2026-11-28T10:00:00Z',
      };
      adminRepo.updateProvider.mockResolvedValue(mockProvider);

      const result = await service.updateProvider('prov-1', {
        name: 'CPX Research Updated',
        is_enabled: true,
        config: { rev_share_bps: 3500 },
      });

      expect(result).toEqual(mockProvider);
      expect(adminRepo.updateProvider).toHaveBeenCalledWith('prov-1', {
        name: 'CPX Research Updated',
        is_enabled: true,
        secret_key: undefined,
        ip_allowlist: undefined,
        config: { rev_share_bps: 3500 },
      });
    });

    it('allows updating secret_key and ip_allowlist', async () => {
      const mockProvider = {
        id: 'prov-1',
        code: 'cpx',
        name: 'CPX Research',
        type: 'survey',
        is_enabled: true,
        config: { rev_share_bps: 3000 },
      };
      adminRepo.updateProvider.mockResolvedValue(mockProvider);

      await service.updateProvider('prov-1', {
        secret_key: 'new-secret',
        ip_allowlist: ['10.0.0.1'],
      });

      expect(adminRepo.updateProvider).toHaveBeenCalledWith('prov-1', {
        name: undefined,
        is_enabled: undefined,
        secret_key: 'new-secret',
        ip_allowlist: ['10.0.0.1'],
        config: undefined,
      });
    });
  });

  describe('testProviderPostback', () => {
    it('sends test postback and returns result', async () => {
      const mockResult = {
        duplicate: false,
        postback_event: { id: 'postback-1', provider_code: 'cpx' },
        wallet: { balance_cached: 100 },
      };
      adminRepo.testProviderPostback.mockResolvedValue(mockResult);

      const result = await service.testProviderPostback('prov-1', {
        user_id: 'user-1',
        payout_coins: 100,
        offer_id: 'offer-1',
      });

      expect(result).toEqual(mockResult);
      expect(adminRepo.testProviderPostback).toHaveBeenCalledWith('prov-1', {
        user_id: 'user-1',
        payout_coins: 100,
        offer_id: 'offer-1',
      });
    });

    it('throws NOT_FOUND when provider does not exist', async () => {
      adminRepo.testProviderPostback.mockRejectedValue(
        new AppException(ErrorCode.NOT_FOUND, 'Provider not found'),
      );

      await expect(
        service.testProviderPostback('invalid-id', { user_id: 'user-1', payout_coins: 100 }),
      ).rejects.toThrow(AppException);
      await expect(
        service.testProviderPostback('invalid-id', { user_id: 'user-1', payout_coins: 100 }),
      ).rejects.toThrow(expect.objectContaining({ code: ErrorCode.NOT_FOUND }));
    });
  });

  // Existing tests for other admin functions
  describe('getDashboardStats', () => {
    it('returns dashboard stats', async () => {
      adminRepo.getDashboardStats.mockResolvedValue({
        totalUsers: 1000,
        pendingWithdrawals: 50,
        pendingKyc: 20,
      });

      const _result = await service.getDashboardStats();

      expect(_result).toEqual({ totalUsers: 1000, pendingWithdrawals: 50, pendingKyc: 20 });
    });
  });

  describe('adjustBalance', () => {
    it('credits balance when type is credit', async () => {
      walletRepo.credit.mockResolvedValue({ balance_cached: 1000 });

      const _result = await service.adjustBalance('admin-1', 'user-1', {
        type: 'credit',
        amount: 500,
        reason: 'Test',
      });

      expect(walletRepo.credit).toHaveBeenCalledWith({
        userId: 'user-1',
        amount: 500,
        source: 'admin_adjustment',
        idempotencyKey: undefined,
        description: 'Test',
        metadata: { actor_id: 'admin-1' },
      });
    });

    it('debits balance when type is debit', async () => {
      walletRepo.debit.mockResolvedValue({ balance_cached: 500 });

      const _result = await service.adjustBalance('admin-1', 'user-1', {
        type: 'debit',
        amount: 500,
        reason: 'Test',
      });

      expect(walletRepo.debit).toHaveBeenCalledWith({
        userId: 'user-1',
        amount: 500,
        source: 'admin_adjustment',
        idempotencyKey: undefined,
        description: 'Test',
        metadata: { actor_id: 'admin-1' },
      });
    });
  });

  describe('broadcastNotification', () => {
    it('maps DTO to repository broadcast and returns recipient count', async () => {
      notificationsRepo.broadcast.mockResolvedValue(42);
      const result = await service.broadcastNotification({
        type: 'new_offer',
        title_en: 'New offer',
        body_en: 'Earn 500 coins',
        title_ne: 'नयाँ अफर',
        data: { offer_id: 'o1' },
        broadcast_key: 'offer-o1',
      });
      expect(result).toEqual({ recipients: 42 });
      expect(notificationsRepo.broadcast).toHaveBeenCalledWith({
        type: 'new_offer',
        titleEn: 'New offer',
        bodyEn: 'Earn 500 coins',
        titleNe: 'नयाँ अफर',
        bodyNe: undefined,
        data: { offer_id: 'o1' },
        broadcastKey: 'offer-o1',
      });
    });
  });
});
