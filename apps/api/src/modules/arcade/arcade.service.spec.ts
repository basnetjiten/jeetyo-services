import { ArcadeService } from './arcade.service';
import { TicTacToeService } from './tic-tac-toe.service';
import { followPearl } from './arcade.engine';

describe('ArcadeService', () => {
  const bonusChances = { grantedToday: jest.fn().mockResolvedValue(0), gameplayState: jest.fn() };
  const repo = {
    getRules: jest.fn(),
    countToday: jest.fn(),
    getScratchPrizes: jest.fn(),
    getSlotPaytable: jest.fn(),
    buyScratch: jest.fn(),
    spinSlots: jest.fn(),
    startCups: jest.fn(),
    pickCup: jest.fn(),
    tttCurrent: jest.fn(),
    tttJoinCode: jest.fn(),
    tttHistory: jest.fn(),
  };
  let service: ArcadeService;

  beforeEach(() => {
    jest.resetAllMocks();
    service = new ArcadeService(repo as any, bonusChances as any);
    bonusChances.grantedToday.mockResolvedValue(0);
    bonusChances.gameplayState.mockResolvedValue(null);
    repo.getScratchPrizes.mockResolvedValue([
      { id: 'a', label: 'No match', symbol: 'none', reward_coins: 0, weight: 3, sort_order: 0 },
      { id: 'b', label: '3 Gems', symbol: 'gem', reward_coins: 100, weight: 1, sort_order: 1 },
    ]);
    repo.getSlotPaytable.mockResolvedValue([
      {
        id: 'n',
        label: 'No win',
        symbol: null,
        match_count: null,
        multiplier: 0,
        weight: 3,
        sort_order: 0,
      },
      {
        id: 'w',
        label: '3 Bells',
        symbol: 'bell',
        match_count: 3,
        multiplier: 2,
        weight: 1,
        sort_order: 1,
      },
    ]);
  });

  it('scratch state uses config with defaults and counts today', async () => {
    repo.getRules.mockResolvedValue({ card_cost: 30 });
    repo.countToday.mockResolvedValue(4);
    const state = await service.scratchState('u1');
    expect(state).toMatchObject({
      enabled: true,
      card_cost: 30,
      daily_limit: 10,
      plays_today: 4,
      plays_remaining: 6,
      top_prize: 100,
    });
    expect(repo.countToday).toHaveBeenCalledWith('scratch_plays', 'u1', expect.any(String));
  });

  it('includes backend-authoritative gameplay eligibility in scratch state', async () => {
    const gameplay = {
      game: 'scratch', free_plays_per_day: 10, free_plays_used_today: 10, free_plays_remaining: 0,
      bonus_chances_granted_today: 0, bonus_plays_used_today: 0, bonus_plays_available: 0,
      total_plays_limit: 10, plays_used_today: 10, plays_remaining: 0, can_play: false,
      can_watch_rewarded_ad: true, cooldown_remaining_seconds: 0,
      next_eligible_at: '2026-12-13T12:08:00.000Z',
    };
    repo.getRules.mockResolvedValue({});
    repo.countToday.mockResolvedValue(10);
    bonusChances.gameplayState.mockResolvedValue(gameplay);

    const state = await service.scratchState('u1');

    expect(bonusChances.gameplayState).toHaveBeenCalledWith('u1', 'scratch');
    expect(state).toMatchObject(gameplay);
  });

  it('scratch odds publish exact chances and the expected return', async () => {
    repo.getRules.mockResolvedValue({ card_cost: 20 });
    const odds = await service.scratchOdds();
    expect(odds.prizes.map((p) => p.probability)).toEqual([0.75, 0.25]);
    expect(odds.expected_coins).toBe(25);
    expect(odds.return_percent).toBe(125);
  });

  it('a bought scratch card comes with a grid matching the drawn prize', async () => {
    repo.buyScratch.mockResolvedValue({ play_id: 'p', symbol: 'gem', reward_coins: 100 });
    const res = await service.buyScratch('u1');
    expect(res.grid.filter((s) => s === 'gem')).toHaveLength(3);
  });

  it('slot state falls back to a valid default bet', async () => {
    repo.getRules.mockResolvedValue({ bet_options: [5, 20], default_bet: 999 });
    repo.countToday.mockResolvedValue(0);
    const state = await service.slotsState('u1');
    expect(state.bet_options).toEqual([5, 20]);
    expect(state.default_bet).toBe(5);
    expect(state.paytable).toEqual([
      { label: '3 Bells', symbol: 'bell', match_count: 3, multiplier: 2 },
    ]);
    expect(state.symbols).toContain('bell');
  });

  it('slot odds report RTP and hit rate', async () => {
    const odds = await service.slotsOdds();
    expect(odds.return_percent).toBe(50);
    expect(odds.hit_percent).toBe(25);
  });

  it('a slot spin returns reels that pay the drawn outcome', async () => {
    repo.spinSlots.mockResolvedValue({ symbol: 'bell', match_count: 3, payout_coins: 20 });
    const res = await service.spinSlots('u1', 10);
    expect(repo.spinSlots).toHaveBeenCalledWith('u1', 10);
    expect(res.reels.slice(0, 3).map((r) => r[1])).toEqual(['bell', 'bell', 'bell']);
    expect(res.reels[3][1]).not.toBe('bell');
  });

  it('cups start sends secret rounds matching the ladder to the RPC', async () => {
    repo.getRules.mockResolvedValue({ multipliers: [2, 4] });
    repo.startCups.mockResolvedValue({ session_id: 's' });
    await service.startCups('u1', 25);
    const [, bet, rounds] = repo.startCups.mock.calls[0];
    expect(bet).toBe(25);
    expect(rounds).toHaveLength(2);
    for (const r of rounds) expect(r.pearl_cup).toBe(followPearl(r.start_cup, r.swaps));
  });

  it('cups state never exposes round secrets', async () => {
    repo.getRules.mockResolvedValue({});
    repo.countToday.mockResolvedValue(1);
    const state = await service.cupsState('u1');
    expect(state).not.toHaveProperty('rounds');
    expect(state).toMatchObject({
      total_rounds: 3,
      multipliers: [1.5, 2.5, 5],
      plays_remaining: 29,
    });
  });

  describe('TicTacToeService', () => {
    let ttt: TicTacToeService;
    beforeEach(() => (ttt = new TicTacToeService(repo as any)));

    it('state merges rules and the open match', async () => {
      repo.getRules.mockResolvedValue({ stake_options: [10, 50], default_stake: 50 });
      repo.tttCurrent.mockResolvedValue(null);
      expect(await ttt.state('u1')).toMatchObject({
        stake_options: [10, 50],
        default_stake: 50,
        turn_seconds: 20,
        current_match: null,
      });
    });

    it('normalizes invite codes and clamps history paging', async () => {
      await ttt.joinByCode('u1', ' ab12cd ');
      expect(repo.tttJoinCode).toHaveBeenCalledWith('u1', 'AB12CD');
      await ttt.history('u1', { limit: 1000, skip: -5 } as any);
      expect(repo.tttHistory).toHaveBeenCalledWith('u1', 100, 0);
    });
  });
});
