import { Injectable } from '@nestjs/common';
import { BasePaginationParams } from '@app/common';
import { MissionsRepository } from '@app/data-access';

export interface MissionClaimResponse {
  coins_awarded: number;
  wallet: {
    balance_cached: number;
    locked_balance: number;
    lifetime_earned: number;
    lifetime_withdrawn: number;
  };
  ledger_entry: {
    id: string;
    amount: number;
    balance_before: number;
    balance_after: number;
    created_at: string;
  };
}

export interface MissionProgressUpdateResponse {
  updated: boolean;
  mission_id?: string;
  mission_type?: string;
  progress_count?: number;
  target_count?: number;
  completed?: boolean;
  just_completed?: boolean;
  reason?: string;
}

@Injectable()
export class MissionsService {
  constructor(private readonly missionsRepo: MissionsRepository) {}

  listForUser(userId: string, pageMeta: BasePaginationParams) {
    return this.missionsRepo.listForUser(userId, {
      limit: pageMeta.limit ?? 20,
      skip: pageMeta.skip ?? 0,
      orderBy: pageMeta.orderBy,
      order: pageMeta.order,
      searchText: pageMeta.searchText,
    });
  }

  claimMission(userId: string, missionId: string): Promise<MissionClaimResponse> {
    return this.missionsRepo.claimMission(userId, missionId);
  }

  /** Internal: Update mission progress for a specific mission type.
   * Called by postback engine, checkin, spin, etc. */
  async updateMissionProgress(
    userId: string,
    missionType: string,
    increment: number = 1,
  ): Promise<MissionProgressUpdateResponse> {
    return this.missionsRepo.updateProgress(userId, missionType, increment);
  }
}
