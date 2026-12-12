import { ProvidersService } from './providers.service';
import { AppException } from '@app/common/exceptions/app.exception';
import { ErrorCode } from '@app/common/enums/error-code.enum';

describe('ProvidersService', () => {
  const providersRepo = {
    listEnabledProviders: jest.fn(),
    listOffers: jest.fn(),
    getOfferById: jest.fn(),
    recordClick: jest.fn(),
  };

  let service: ProvidersService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ProvidersService(providersRepo as any);
  });

  describe('listEnabledProviders', () => {
    it('delegates to repository', async () => {
      const mockProviders = [
        {
          id: '1',
          code: 'cpx',
          name: 'CPX Research',
          type: 'survey',
          is_enabled: true,
          config: {},
        },
      ];
      providersRepo.listEnabledProviders.mockResolvedValue(mockProviders);

      const result = await service.listEnabledProviders();

      expect(result).toEqual(mockProviders);
      expect(providersRepo.listEnabledProviders).toHaveBeenCalled();
    });
  });

  describe('listOffers', () => {
    it('returns filtered offers with pagination', async () => {
      const mockOffers = [
        {
          id: 'offer-1',
          title: 'Quick Survey',
          description: 'Short survey',
          type: 'survey',
          payout_coins: 100,
          icon_url: 'https://cdn.example.com/icon.png',
          categories: ['survey'],
          sort_order: 1,
        },
        {
          id: 'offer-2',
          title: 'Install Game',
          description: 'Play game to level 5',
          type: 'cpi',
          payout_coins: 500,
          icon_url: 'https://cdn.example.com/icon2.png',
          categories: ['game'],
          sort_order: 2,
        },
      ];
      providersRepo.listOffers.mockResolvedValue({
        data: mockOffers,
        pagination: { total: 2, hasNextPage: false },
      });

      const result = await service.listOffers(
        { limit: 20, skip: 0 },
        { provider: 'cpx', country: 'NP', type: 'survey' },
      );

      expect(result.data).toHaveLength(2);
      expect(result.data[0]).toMatchObject({
        id: 'offer-1',
        title: 'Quick Survey',
        type: 'survey',
        payout_coins: 100,
      });
      // Verify payout_usd is NOT included
      expect(result.data[0]).not.toHaveProperty('payout_usd');
      expect(providersRepo.listOffers).toHaveBeenCalledWith(
        { limit: 20, skip: 0, orderBy: undefined, order: undefined, searchText: undefined },
        { provider: 'cpx', country: 'NP', type: 'survey' },
      );
    });

    it('uses default pagination when not provided', async () => {
      providersRepo.listOffers.mockResolvedValue({
        data: [],
        pagination: { total: 0, hasNextPage: false },
      });

      await service.listOffers({}, { country: 'NP' });

      expect(providersRepo.listOffers).toHaveBeenCalledWith(
        { limit: 20, skip: 0, orderBy: undefined, order: undefined, searchText: undefined },
        { provider: undefined, country: 'NP', type: undefined },
      );
    });
  });

  describe('clickOffer', () => {
    it('records click and returns launch_url with click_id and payout_coins', async () => {
      const mockClick = {
        id: 'click-uuid-1',
        click_id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
        tracking_url:
          'https://offers.example.com/track?user_id=user-1&click_id=a1b2c3d4-e5f6-7890-abcd-ef1234567890&gaid={gaid}',
      };
      const mockOffer = {
        id: 'offer-1',
        payout_coins: 150,
        click_url_template:
          'https://offers.example.com/track?user_id={{user_id}}&click_id={{click_id}}&gaid={{gaid}}',
      };

      providersRepo.recordClick.mockResolvedValue(mockClick);
      providersRepo.getOfferById.mockResolvedValue(mockOffer);

      const result = await service.clickOffer('user-1', 'offer-1', '127.0.0.1', 'Test Agent');

      expect(result).toEqual({
        click_id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
        launch_url: mockClick.tracking_url,
        payout_coins: 150,
      });
      expect(providersRepo.recordClick).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          offerId: 'offer-1',
          ip: '127.0.0.1',
          userAgent: 'Test Agent',
        }),
      );
    });

    it('throws OFFER_UNAVAILABLE when offer not found', async () => {
      providersRepo.recordClick.mockResolvedValue({ click_id: 'click-1', tracking_url: 'url' });
      providersRepo.getOfferById.mockRejectedValue(new AppException(ErrorCode.OFFER_UNAVAILABLE));

      await expect(service.clickOffer('user-1', 'invalid-offer')).rejects.toThrow(AppException);
      await expect(service.clickOffer('user-1', 'invalid-offer')).rejects.toThrow(
        expect.objectContaining({ code: ErrorCode.OFFER_UNAVAILABLE }),
      );
    });
  });
});
