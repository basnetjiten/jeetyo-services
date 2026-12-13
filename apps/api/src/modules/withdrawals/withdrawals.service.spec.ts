import { presentWithdrawal, WithdrawalsService } from './withdrawals.service';

const baseWithdrawal = {
  id: 'w-1',
  user_id: 'u-1',
  method: 'esewa',
  payout_account_snapshot: { account_id: '9800000001', account_number_encrypted: 'v1:x' },
  coins_amount: 5000,
  npr_amount: 50,
  fee_coins: 0,
  bonus_coins: 0,
  status: 'requested',
  fraud_score_snapshot: 75,
  fraud_reasons: ['emulator', 'multi_account'],
  account_id_hash: 'hash',
  account_last4: '0001',
  account_name: 'Ram',
  tx_reference: null,
  rejection_reason: null,
  requested_at: '2026-11-29T00:00:00Z',
  created_at: '2026-11-29T00:00:00Z',
} as any;

describe('presentWithdrawal', () => {
  it('never exposes fraud data, account hashes or the payout snapshot', () => {
    const v = presentWithdrawal(baseWithdrawal) as Record<string, unknown>;
    for (const k of [
      'fraud_score_snapshot',
      'fraud_reasons',
      'account_id_hash',
      'payout_account_snapshot',
      'user_id',
    ]) {
      expect(v).not.toHaveProperty(k);
    }
    expect(v).toMatchObject({ account_last4: '0001', cancellable: true, npr_amount: 50 });
  });

  it('shows tx_reference only when paid and rejection_reason only when rejected/failed', () => {
    expect(
      presentWithdrawal({ ...baseWithdrawal, status: 'approved', tx_reference: 'T1' }).tx_reference,
    ).toBeNull();
    expect(
      presentWithdrawal({ ...baseWithdrawal, status: 'paid', tx_reference: 'T1' }).tx_reference,
    ).toBe('T1');
    expect(
      presentWithdrawal({ ...baseWithdrawal, status: 'rejected', rejection_reason: 'mismatch' })
        .rejection_reason,
    ).toBe('mismatch');
  });
});

describe('WithdrawalsService', () => {
  const withdrawalsRepo = {
    getConfig: jest.fn(),
    getCoinRates: jest.fn(),
    getPayoutCurrency: jest.fn(),
    findOpenForUser: jest.fn(),
    request: jest.fn(),
    transition: jest.fn(),
    findByIdForUser: jest.fn(),
    listEvents: jest.fn(),
    listByUser: jest.fn(),
  };
  const walletRepo = { getWallet: jest.fn() };
  const kycRepo = { getProfile: jest.fn() };
  let service: WithdrawalsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new WithdrawalsService(withdrawalsRepo as any, walletRepo as any, kycRepo as any);
    withdrawalsRepo.getConfig.mockResolvedValue({
      tiers: [
        { coins: 5000, bonus_coins: 0, methods: ['esewa', 'khalti'] },
        { coins: 25000, bonus_coins: 500 },
        { coins: 5000, bonus_coins: 0, currency: 'USD', methods: ['paypal'] },
        { coins: 5000, bonus_coins: 0, currency: 'INR', methods: ['upi'] },
      ],
      max_open_requests: 1,
      max_requests_per_day: 1,
    });
    walletRepo.getWallet.mockResolvedValue({ balance_cached: 6000, locked_balance: 0 });
    withdrawalsRepo.getCoinRates.mockResolvedValue({ NPR: 100, USD: 100, INR: 100 });
    withdrawalsRepo.getPayoutCurrency.mockResolvedValue('NPR');
  });

  it('options: lists tiers with affordability and blockers when KYC is incomplete', async () => {
    kycRepo.getProfile.mockResolvedValue(null);
    withdrawalsRepo.findOpenForUser.mockResolvedValue(null);

    const res = await service.getOptions('u-1');
    expect(res.eligible).toBe(false);
    expect(res.blockers).toEqual(['PHONE_NOT_VERIFIED', 'NO_PAYOUT_ACCOUNT']);
    expect(res.currency).toBe('NPR');
    expect(res.methods).toEqual(['esewa', 'khalti', 'bank']);
    expect(res.tiers).toEqual([
      {
        coins: 5000,
        currency: 'NPR',
        amount: 50,
        npr: 50,
        bonus_coins: 0,
        methods: ['esewa', 'khalti'],
        affordable: true,
      },
      {
        coins: 25000,
        currency: 'NPR',
        amount: 250,
        npr: 250,
        bonus_coins: 500,
        methods: ['esewa', 'khalti', 'bank'],
        affordable: false,
      },
    ]);
  });

  it('options: USD shows only PayPal tiers priced at 100 coins per $1', async () => {
    withdrawalsRepo.getPayoutCurrency.mockResolvedValue('USD');
    walletRepo.getWallet.mockResolvedValue({ balance_cached: 25000, locked_balance: 0 });
    kycRepo.getProfile.mockResolvedValue({
      level: 'basic',
      phone_verified: true,
      wallet_esewa_id: '9800000001',
    });
    withdrawalsRepo.findOpenForUser.mockResolvedValue(null);

    const res = await service.getOptions('u-1');
    expect(res.currency).toBe('USD');
    expect(res.methods).toEqual(['paypal']);
    expect(res.tiers).toEqual([
      {
        coins: 5000,
        currency: 'USD',
        amount: 50,
        npr: 50,
        bonus_coins: 0,
        methods: ['paypal'],
        affordable: true,
      },
    ]);
    // An eSewa account does not unlock PayPal withdrawals
    expect(res.blockers).toEqual(['NO_PAYOUT_ACCOUNT']);
  });

  it('options: an explicit currency overrides the setting (INR → UPI at 100 coins per ₹1)', async () => {
    kycRepo.getProfile.mockResolvedValue({
      level: 'basic',
      phone_verified: true,
      upi_id: 'ram@okaxis',
    });
    withdrawalsRepo.findOpenForUser.mockResolvedValue(null);

    const res = await service.getOptions('u-1', 'INR');
    expect(res).toMatchObject({ currency: 'INR', preferred_currency: 'NPR', eligible: true });
    expect(res.tiers.map((t) => [t.coins, t.amount])).toEqual([[5000, 50]]);
  });

  it('presentWithdrawal reports currency and payout amount', () => {
    const v = presentWithdrawal({
      ...baseWithdrawal,
      method: 'paypal',
      currency: 'USD',
      payout_amount: 2.5,
      npr_amount: 500,
    });
    expect(v).toMatchObject({ method: 'paypal', currency: 'USD', payout_amount: 2.5, npr_amount: 500 });
    // legacy rows without currency fall back to NPR / npr_amount
    expect(presentWithdrawal(baseWithdrawal)).toMatchObject({ currency: 'NPR', payout_amount: 50 });
  });

  it('options: eligible with basic KYC; blocked while a withdrawal is open', async () => {
    kycRepo.getProfile.mockResolvedValue({
      level: 'basic',
      phone_verified: true,
      wallet_esewa_id: '9800000001',
    });
    withdrawalsRepo.findOpenForUser
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(baseWithdrawal);

    const ok = await service.getOptions('u-1');
    expect(ok).toMatchObject({
      eligible: true,
      kyc_level: 'basic',
      methods_available: { esewa: true, bank: false },
    });

    const busy = await service.getOptions('u-1');
    expect(busy.blockers).toEqual(['WITHDRAWAL_IN_PROGRESS']);
    expect(busy.open_withdrawal?.id).toBe('w-1');
  });

  it('request delegates to the atomic RPC and strips internal fields', async () => {
    withdrawalsRepo.request.mockResolvedValue({
      withdrawal: baseWithdrawal,
      wallet: { balance_cached: 1000, locked_balance: 5000 },
      fraud: { score: 75 },
    });
    const res = await service.requestWithdrawal('u-1', 'esewa', 5000, 'idem-1');
    expect(withdrawalsRepo.request).toHaveBeenCalledWith({
      userId: 'u-1',
      method: 'esewa',
      coins: 5000,
      idempotencyKey: 'idem-1',
    });
    expect(res.wallet).toEqual({ available_coins: 1000, locked_coins: 5000 });
    expect(res).not.toHaveProperty('fraud');
    expect(res.withdrawal).not.toHaveProperty('fraud_score_snapshot');
  });

  it('request with no amount withdraws the whole balance (resolved in SQL)', async () => {
    withdrawalsRepo.request.mockResolvedValue({
      withdrawal: baseWithdrawal,
      wallet: { balance_cached: 0, locked_balance: 7300 },
    });
    const res = await service.requestWithdrawal('u-1', 'paypal', null, 'idem-2');
    expect(withdrawalsRepo.request).toHaveBeenCalledWith({
      userId: 'u-1',
      method: 'paypal',
      coins: null,
      idempotencyKey: 'idem-2',
    });
    expect(res.wallet).toEqual({ available_coins: 0, locked_coins: 7300 });
  });

  it('options: minimum is the smallest tier of the currency', async () => {
    kycRepo.getProfile.mockResolvedValue(null);
    withdrawalsRepo.findOpenForUser.mockResolvedValue(null);
    const res = await service.getOptions('u-1');
    expect(res.minimum_coins).toBe(5000);
  });

  it('cancel checks ownership first, then runs the cancel transition', async () => {
    withdrawalsRepo.findByIdForUser.mockResolvedValue(baseWithdrawal);
    withdrawalsRepo.transition.mockResolvedValue({
      withdrawal: { ...baseWithdrawal, status: 'cancelled' },
      wallet: { balance_cached: 6000, locked_balance: 0 },
    });
    const res = await service.cancelWithdrawal('u-1', 'w-1', 'changed my mind');
    expect(withdrawalsRepo.findByIdForUser).toHaveBeenCalledWith('u-1', 'w-1');
    expect(withdrawalsRepo.transition).toHaveBeenCalledWith({
      withdrawalId: 'w-1',
      action: 'cancel',
      actorId: 'u-1',
      reason: 'changed my mind',
    });
    expect(res.withdrawal.status).toBe('cancelled');
  });

  it('cancel propagates NOT_FOUND for someone else’s withdrawal without transitioning', async () => {
    withdrawalsRepo.findByIdForUser.mockRejectedValue(new Error('NOT_FOUND'));
    await expect(service.cancelWithdrawal('u-2', 'w-1')).rejects.toThrow('NOT_FOUND');
    expect(withdrawalsRepo.transition).not.toHaveBeenCalled();
  });
});
