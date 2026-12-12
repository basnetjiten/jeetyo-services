import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { ReferralsService } from './referrals.service';

describe('ReferralsService', () => {
  const referralsRepo = { apply: jest.fn(), stats: jest.fn() };
  let service: ReferralsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ReferralsService(referralsRepo as any);
  });

  it('normalizes the code (trim + upper) before applying', async () => {
    referralsRepo.apply.mockResolvedValue({ bonus_coins: 250 });
    await service.apply('user-1', '  ab12cd34 ');
    expect(referralsRepo.apply).toHaveBeenCalledWith('user-1', 'AB12CD34');
  });

  it('propagates SELF_REFERRAL from the database', async () => {
    referralsRepo.apply.mockRejectedValue(new AppException(ErrorCode.SELF_REFERRAL));
    await expect(service.apply('user-1', 'MYCODE')).rejects.toMatchObject({
      code: ErrorCode.SELF_REFERRAL,
    });
  });

  it('propagates ALREADY_REFERRED from the database', async () => {
    referralsRepo.apply.mockRejectedValue(new AppException(ErrorCode.ALREADY_REFERRED));
    await expect(service.apply('user-1', 'OTHER')).rejects.toMatchObject({
      code: ErrorCode.ALREADY_REFERRED,
    });
  });

  it('returns referral stats from the repository', async () => {
    const stats = {
      code: 'AB12CD34',
      total_referrals: 2,
      qualified_referrals: 1,
      pending_referrals: 1,
      lifetime_commission_coins: 35,
      recent_commissions: [],
      referral_list: [],
    };
    referralsRepo.stats.mockResolvedValue(stats);
    await expect(service.stats('user-1')).resolves.toEqual(stats);
  });
});
