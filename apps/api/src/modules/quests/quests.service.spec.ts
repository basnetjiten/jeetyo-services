import { LeaderboardsService } from '../leaderboards/leaderboards.service';
import { QuestsService } from './quests.service';

describe('QuestsService / LeaderboardsService', () => {
  it('quest list and claim delegate to the validating RPCs', async () => {
    const repo = {
      listForUser: jest.fn().mockResolvedValue([]),
      claim: jest.fn().mockResolvedValue({ reward_coins: 300 }),
    };
    const service = new QuestsService(repo as any);
    await service.list('u1');
    await expect(service.claim('u1', 'q1')).resolves.toEqual({ reward_coins: 300 });
    expect(repo.claim).toHaveBeenCalledWith('u1', 'q1');
  });

  it('leaderboard view clamps the limit and passes the caller for "me"', async () => {
    const repo = { listOpen: jest.fn(), view: jest.fn() };
    const service = new LeaderboardsService(repo as any);
    await service.view('b1', 'u1', 5000);
    expect(repo.view).toHaveBeenCalledWith('b1', 'u1', 100);
    await service.view('b1', 'u1');
    expect(repo.view).toHaveBeenLastCalledWith('b1', 'u1', 100);
  });
});
