import { DLQ_REPLAY_HEADER, OpsService } from './ops.service';

describe('OpsService', () => {
  const ops = {
    claimDeadLetters: jest.fn(),
    completeDeadLetter: jest.fn(),
    alerts: jest.fn(),
    purgeExpiredData: jest.fn(),
  };
  const accounts = { dueForDeletion: jest.fn(), executeDeletion: jest.fn() };
  const env: Record<string, string> = {
    SUPABASE_URL: 'https://ref.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'svc',
    APP_ENV: 'test',
  };
  const config: any = { get: (k: string) => env[k], getOrThrow: (k: string) => env[k] };
  let service: OpsService;
  const fetchMock = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    (global as any).fetch = fetchMock;
    service = new OpsService(ops as any, accounts as any, config);
  });

  const letter = {
    id: 'dl1',
    function_name: 'postback',
    provider_code: 'cpx_research',
    method: 'POST',
    path: '/postback/cpx_research',
    query: '?a=1',
    body: '{"trans_id":"t1"}',
    headers: { 'content-type': 'application/json' },
    attempts: 1,
    max_attempts: 6,
  };

  it('replays with the service-role token + replay header and resolves business outcomes', async () => {
    ops.claimDeadLetters.mockResolvedValue([letter]);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'credited' }),
    });
    await expect(service.replayDeadLetters()).resolves.toEqual({ replayed: 1, resolved: 1 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://ref.supabase.co/functions/v1/postback/cpx_research?a=1');
    expect(init.headers.authorization).toBe('Bearer svc');
    expect(init.headers[DLQ_REPLAY_HEADER]).toBe('dl1');
    expect(ops.completeDeadLetter).toHaveBeenCalledWith(
      'dl1',
      true,
      { status: 'credited' },
      undefined,
    );
  });

  it('keeps retrying on INTERNAL_ERROR or network failure', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ code: 'INTERNAL_ERROR', message: 'db down' }),
    });
    expect((await service.replayOne(letter)).success).toBe(false);
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    expect(await service.replayOne(letter)).toEqual({ success: false, error: 'ECONNRESET' });
  });

  it('posts only triggered alerts to the webhook', async () => {
    env.ALERT_WEBHOOK_URL = 'https://hooks.example/x';
    ops.alerts.mockResolvedValue([
      { key: 'withdrawal_queue', value: 150, threshold: 100, triggered: true },
      { key: 'fraud_flags_today', value: 2, threshold: 10, triggered: false },
    ]);
    fetchMock.mockResolvedValue({ ok: true });
    const triggered = await service.evaluateAlerts();
    expect(triggered.map((a) => a.key)).toEqual(['withdrawal_queue']);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).text).toContain('withdrawal_queue: 150');
    delete env.ALERT_WEBHOOK_URL;
  });

  it('one failed deletion does not block the rest', async () => {
    accounts.dueForDeletion.mockResolvedValue(['u1', 'u2']);
    accounts.executeDeletion
      .mockRejectedValueOnce(new Error('WITHDRAWAL_IN_PROGRESS'))
      .mockResolvedValueOnce({});
    await expect(service.processDueDeletions()).resolves.toEqual({ deleted: 1, failed: 1 });
    expect(accounts.executeDeletion).toHaveBeenLastCalledWith('u2', 'u2', false);
  });
});
