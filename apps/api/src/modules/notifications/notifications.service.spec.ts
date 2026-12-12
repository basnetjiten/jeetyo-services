import { ErrorCode } from '@app/common/enums/error-code.enum';
import { DEFAULT_NOTIFICATION_PREFERENCES } from '@app/data-access';
import { localizeNotification, NotificationsService } from './notifications.service';

const baseNotification = {
  id: 'n1',
  user_id: 'u1',
  type: 'withdrawal_update' as const,
  title_en: 'Withdrawal paid',
  title_ne: 'निकासी भुक्तानी भयो',
  body_en: 'Rs 50 sent',
  body_ne: null,
  data: {},
  read: false,
  read_at: null,
  dedupe_key: null,
  sent_at: null,
  created_at: '2026-11-29T00:00:00Z',
};

describe('localizeNotification', () => {
  it('uses Nepali when available and falls back to English per field', () => {
    const n = localizeNotification(baseNotification, 'ne');
    expect(n.title).toBe('निकासी भुक्तानी भयो');
    expect(n.body).toBe('Rs 50 sent');
  });

  it('uses English for en locale', () => {
    expect(localizeNotification(baseNotification, 'en').title).toBe('Withdrawal paid');
  });
});

describe('NotificationsService', () => {
  const repo = {
    listForUser: jest.fn(),
    unreadCount: jest.fn(),
    markRead: jest.fn(),
    markAllRead: jest.fn(),
    registerPushToken: jest.fn(),
    unregisterPushToken: jest.fn(),
    getPreferences: jest.fn(),
    upsertPreferences: jest.fn(),
  };
  let service: NotificationsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new NotificationsService(repo as any);
  });

  it('lists localized notifications with unread count', async () => {
    repo.listForUser.mockResolvedValue({
      data: [baseNotification],
      pagination: { total: 1, hasNextPage: false },
    });
    repo.unreadCount.mockResolvedValue(1);

    const res = await service.list('u1', 'ne', { limit: 20, skip: 0 } as any, true);
    expect(repo.listForUser).toHaveBeenCalledWith('u1', { limit: 20, skip: 0 }, true);
    expect(res.unread_count).toBe(1);
    expect(res.data[0].title).toBe('निकासी भुक्तानी भयो');
  });

  it('throws NOT_FOUND when marking someone else’s notification', async () => {
    repo.markRead.mockResolvedValue(null);
    await expect(service.markRead('u1', 'en', 'n-other')).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it('registers a trimmed push token', async () => {
    repo.registerPushToken.mockResolvedValue({
      id: 't1',
      platform: 'android',
      active: true,
      last_seen: 'now',
    });
    await service.registerPushToken('u1', { token: '  fcm-token ', platform: 'android' });
    expect(repo.registerPushToken).toHaveBeenCalledWith({
      userId: 'u1',
      token: 'fcm-token',
      platform: 'android',
      deviceIdHash: undefined,
    });
  });

  it('returns defaults (22:00–07:00 NPT quiet hours) when no preferences row exists', async () => {
    repo.getPreferences.mockResolvedValue({ user_id: 'u1', ...DEFAULT_NOTIFICATION_PREFERENCES });
    const prefs = await service.getPreferences('u1');
    expect(prefs).toMatchObject({
      checkin_reminder: true,
      quiet_hours_start: '22:00',
      quiet_hours_end: '07:00',
      timezone: 'Asia/Kathmandu',
    });
  });

  it('only patches provided fields', async () => {
    repo.upsertPreferences.mockResolvedValue({
      user_id: 'u1',
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      promo: false,
    });
    await service.updatePreferences('u1', { promo: false });
    expect(repo.upsertPreferences).toHaveBeenCalledWith('u1', { promo: false });
  });

  it('rejects updating only one end of quiet hours', async () => {
    await expect(
      service.updatePreferences('u1', { quiet_hours_start: '23:00' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    expect(repo.upsertPreferences).not.toHaveBeenCalled();
  });

  it('allows disabling quiet hours with both null', async () => {
    repo.upsertPreferences.mockResolvedValue({
      user_id: 'u1',
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      quiet_hours_start: null,
      quiet_hours_end: null,
    });
    const prefs = await service.updatePreferences('u1', {
      quiet_hours_start: null,
      quiet_hours_end: null,
    });
    expect(repo.upsertPreferences).toHaveBeenCalledWith('u1', {
      quiet_hours_start: null,
      quiet_hours_end: null,
    });
    expect(prefs.quiet_hours_start).toBeNull();
  });
});
