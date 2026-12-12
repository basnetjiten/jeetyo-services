import { ComplianceService } from './compliance.service';
import { legalDocument, LEGAL_DOCUMENTS } from './legal-content';

describe('ComplianceService', () => {
  const accounts = {
    requestDeletion: jest.fn().mockResolvedValue({ status: 'pending_deletion' }),
    cancelDeletion: jest.fn(),
    executeDeletion: jest.fn().mockResolvedValue({ deleted: true }),
    exportData: jest.fn(),
  };
  const service = new ComplianceService(accounts as any);
  beforeEach(() => jest.clearAllMocks());

  it('user confirmation respects the grace period (force=false)', async () => {
    await service.confirmDeletion('u1');
    expect(accounts.executeDeletion).toHaveBeenCalledWith('u1', 'u1', false);
  });

  it('admin force-deletion requests first, then executes with force and the admin as actor', async () => {
    accounts.requestDeletion.mockRejectedValueOnce(new Error('already pending'));
    await service.forceDeletion('admin-1', 'u1');
    expect(accounts.executeDeletion).toHaveBeenCalledWith('u1', 'admin-1', true);
  });

  it('serves versioned legal documents in en/ne with English governing', () => {
    const en = legalDocument('privacy', 'en');
    expect(en.content).toContain('Privacy Policy');
    expect(en.version).toBe(LEGAL_DOCUMENTS.privacy.version);
    const ne = legalDocument('terms', 'ne');
    expect(ne.title).toBe('सेवा सर्तहरू');
    expect(ne.governing_locale).toBe('en');
    expect(() => legalDocument('cookies' as any, 'en')).toThrow();
  });

  it('publishes Official Rules: 18+, no purchase, fixed ratio, odds and prize terms', () => {
    const rules = legalDocument('rules', 'en');
    expect(rules.title).toBe('Official Rules');
    for (const must of ['18 or older', 'No purchase', '100 coins = NPR 1', 'Selection method', 'odds', 'credited automatically when the board closes', 'not guaranteed income', 'streak shield']) {
      expect(rules.content).toContain(must);
    }
    expect(legalDocument('rules', 'ne').title).toBe('आधिकारिक नियमहरू');
  });

  it('every legal document requires 18+, never 16', () => {
    for (const key of ['privacy', 'terms', 'rules'] as const) {
      for (const locale of ['en', 'ne'] as const) {
        const { content } = legalDocument(key, locale);
        expect(content).not.toMatch(/\b16\b|१६/);
      }
    }
  });
});
