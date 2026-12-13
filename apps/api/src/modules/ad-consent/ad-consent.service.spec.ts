import { AdConsentService } from './ad-consent.service';

describe('AdConsentService', () => {
  const row = {
    user_id: 'u1',
    ads_personalization: 'denied' as const,
    tracking: 'not_determined' as const,
    consent_version: 1,
    platform: 'android' as const,
    app_version: '1.0.0',
    decided_at: '2026-12-13T00:00:00Z',
    created_at: '2026-12-13T00:00:00Z',
    updated_at: '2026-12-13T00:00:00Z',
  };
  const repo = { findForUser: jest.fn(), save: jest.fn() };
  const service = new AdConsentService(repo as never);

  beforeEach(() => jest.resetAllMocks());

  it('reports undecided when the user has not answered yet', async () => {
    repo.findForUser.mockResolvedValue(null);
    await expect(service.get('u1')).resolves.toMatchObject({ decided: false, consent_version: 0 });
  });

  it('returns the saved choice', async () => {
    repo.findForUser.mockResolvedValue(row);
    await expect(service.get('u1')).resolves.toMatchObject({
      decided: true,
      ads_personalization: 'denied',
      tracking: 'not_determined',
    });
  });

  it('saves with platform defaulting to other', async () => {
    repo.save.mockResolvedValue({ ...row, platform: 'other', ads_personalization: 'allowed' });
    const res = await service.save('u1', { ads_personalization: 'allowed', tracking: 'allowed', consent_version: 1 });
    expect(repo.save).toHaveBeenCalledWith({
      userId: 'u1',
      adsPersonalization: 'allowed',
      tracking: 'allowed',
      consentVersion: 1,
      platform: 'other',
      appVersion: null,
    });
    expect(res).toMatchObject({ decided: true, ads_personalization: 'allowed' });
  });
});
