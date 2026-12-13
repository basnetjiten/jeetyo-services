import { Injectable } from '@nestjs/common';
import { AdConsentsRepository, type UserAdConsentRecord } from '@app/data-access';
import { SaveAdConsentDto } from './ad-consent.dto';

/** Public shape: `decided: false` means the app must ask before the dashboard. */
export function presentAdConsent(row: UserAdConsentRecord | null) {
  if (!row) {
    return { decided: false, ads_personalization: null, tracking: null, consent_version: 0, decided_at: null };
  }
  return {
    decided: true,
    ads_personalization: row.ads_personalization,
    tracking: row.tracking,
    consent_version: Number(row.consent_version),
    platform: row.platform,
    decided_at: row.decided_at,
  };
}

@Injectable()
export class AdConsentService {
  constructor(private readonly repo: AdConsentsRepository) {}

  async get(userId: string) {
    return presentAdConsent(await this.repo.findForUser(userId));
  }

  async save(userId: string, dto: SaveAdConsentDto) {
    const row = await this.repo.save({
      userId,
      adsPersonalization: dto.ads_personalization,
      tracking: dto.tracking,
      consentVersion: dto.consent_version,
      platform: dto.platform ?? 'other',
      appVersion: dto.app_version ?? null,
    });
    return presentAdConsent(row);
  }
}
