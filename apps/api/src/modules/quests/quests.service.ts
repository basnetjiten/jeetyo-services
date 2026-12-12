import { Injectable } from '@nestjs/common';
import { QuestRepository } from '@app/data-access';

@Injectable()
export class QuestsService {
  constructor(private readonly questRepo: QuestRepository) {}

  /** Active quest chains with per-step progress computed server-side. */
  list(userId: string) {
    return this.questRepo.listForUser(userId);
  }

  /** Re-validates every step in SQL; credits once. Same RPC as Edge Function /quest-claim. */
  claim(userId: string, questId: string) {
    return this.questRepo.claim(userId, questId);
  }
}
