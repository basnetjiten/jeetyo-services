import { PushDispatcherService } from './push-dispatcher.service';

const item = (overrides: Record<string, unknown> = {}) => ({
  queue_id: 'q1',
  notification_id: 'n1',
  user_id: 'u1',
  attempts: 1,
  title: 'Hello',
  body: 'World',
  data: { type: 'system' },
  type: 'system',
  tokens: ['tok-a', 'tok-b'],
  ...overrides,
});

describe('PushDispatcherService', () => {
  const repo = { claimPushBatch: jest.fn(), completePush: jest.fn() };
  const fcm = { isEnabled: jest.fn(), sendPushNotifications: jest.fn() };
  let service: PushDispatcherService;

  beforeEach(() => {
    jest.clearAllMocks();
    fcm.isEnabled.mockReturnValue(true);
    service = new PushDispatcherService(repo as any, fcm as any);
  });

  it('marks sent and deactivates invalid tokens on partial success', async () => {
    repo.claimPushBatch.mockResolvedValue([item()]);
    fcm.sendPushNotifications.mockResolvedValue({
      successCount: 1,
      failureCount: 1,
      invalidTokens: ['tok-b'],
    });

    const summary = await service.dispatchDue();
    expect(summary).toEqual({ claimed: 1, sent: 1, failed: 0, skipped: 0 });
    expect(fcm.sendPushNotifications).toHaveBeenCalledWith(['tok-a', 'tok-b'], {
      title: 'Hello',
      body: 'World',
      data: { type: 'system' },
    });
    expect(repo.completePush).toHaveBeenCalledWith({
      queueId: 'q1',
      status: 'sent',
      invalidTokens: ['tok-b'],
    });
  });

  it('skips without calling FCM when push is not configured', async () => {
    fcm.isEnabled.mockReturnValue(false);
    repo.claimPushBatch.mockResolvedValue([item()]);
    const summary = await service.dispatchDue();
    expect(summary.skipped).toBe(1);
    expect(fcm.sendPushNotifications).not.toHaveBeenCalled();
    expect(repo.completePush).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'skipped', error: 'PUSH_NOT_CONFIGURED' }),
    );
  });

  it('skips rows whose user has no active tokens', async () => {
    repo.claimPushBatch.mockResolvedValue([item({ tokens: [] })]);
    await service.dispatchDue();
    expect(repo.completePush).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'skipped', error: 'NO_ACTIVE_TOKENS' }),
    );
  });

  it('marks failed (retryable) on transient FCM error', async () => {
    repo.claimPushBatch.mockResolvedValue([item()]);
    fcm.sendPushNotifications.mockResolvedValue({
      successCount: 0,
      failureCount: 2,
      invalidTokens: [],
      error: 'UNAVAILABLE',
    });
    const summary = await service.dispatchDue();
    expect(summary.failed).toBe(1);
    expect(repo.completePush).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', error: 'UNAVAILABLE' }),
    );
  });

  it('skips (no retry) when every token is invalid', async () => {
    repo.claimPushBatch.mockResolvedValue([item()]);
    fcm.sendPushNotifications.mockResolvedValue({
      successCount: 0,
      failureCount: 2,
      invalidTokens: ['tok-a', 'tok-b'],
    });
    await service.dispatchDue();
    expect(repo.completePush).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'skipped', error: 'ALL_TOKENS_INVALID' }),
    );
  });

  it('does not run overlapping batches', async () => {
    let release: (v: unknown) => void = () => {};
    repo.claimPushBatch.mockReturnValueOnce(new Promise((r) => (release = r)));
    const first = service.dispatchDue();
    const second = await service.dispatchDue();
    expect(second.claimed).toBe(0);
    release([]);
    await first;
    expect(repo.claimPushBatch).toHaveBeenCalledTimes(1);
  });
});
