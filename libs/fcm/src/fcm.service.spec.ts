import { ConfigService } from '@nestjs/config';

const sendEachForMulticast = jest.fn();
jest.mock('firebase-admin', () => ({
  apps: [],
  initializeApp: jest.fn(),
  credential: { cert: jest.fn(() => ({})) },
  messaging: () => ({ sendEachForMulticast }),
}));

import { FcmService } from './fcm.service';

const configWith = (values: Record<string, string | undefined>) =>
  ({ get: (key: string) => values[key] }) as unknown as ConfigService;

const CREDS = {
  FIREBASE_PROJECT_ID: 'jeetyo-test',
  FIREBASE_CLIENT_EMAIL: 'sa@jeetyo-test.iam.gserviceaccount.com',
  FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----',
};

describe('FcmService', () => {
  beforeEach(() => sendEachForMulticast.mockReset());

  it('is disabled and skips sending when credentials are missing', async () => {
    const svc = new FcmService(configWith({}));
    expect(svc.isEnabled()).toBe(false);
    const res = await svc.sendPushNotifications(['tok'], { title: 't', body: 'b' });
    expect(res.error).toBe('PUSH_NOT_CONFIGURED');
    expect(sendEachForMulticast).not.toHaveBeenCalled();
  });

  it('returns NO_TOKENS for empty token list', async () => {
    const svc = new FcmService(configWith(CREDS));
    const res = await svc.sendPushNotifications(['', '  '], { title: 't', body: 'b' });
    expect(res.error).toBe('NO_TOKENS');
  });

  it('stringifies data and reports invalid tokens', async () => {
    sendEachForMulticast.mockResolvedValue({
      successCount: 1,
      failureCount: 1,
      responses: [
        { success: true },
        { success: false, error: { code: 'messaging/registration-token-not-registered' } },
      ],
    });
    const svc = new FcmService(configWith(CREDS));
    expect(svc.isEnabled()).toBe(true);

    const res = await svc.sendPushNotifications(['good', 'dead', 'good'], {
      title: 't',
      body: 'b',
      data: { id: 42, nested: { a: 1 }, skip: null },
    });

    const msg = sendEachForMulticast.mock.calls[0][0];
    expect(msg.tokens).toEqual(['good', 'dead']);
    expect(msg.data).toEqual({ id: '42', nested: '{"a":1}' });
    expect(res).toEqual({ successCount: 1, failureCount: 1, invalidTokens: ['dead'] });
  });

  it('does not throw when FCM errors', async () => {
    sendEachForMulticast.mockRejectedValue(new Error('boom'));
    const svc = new FcmService(configWith(CREDS));
    const res = await svc.sendPushNotifications(['tok'], { title: 't', body: 'b' });
    expect(res.error).toBe('boom');
  });
});
