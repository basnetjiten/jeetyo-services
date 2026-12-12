import { Injectable } from '@nestjs/common';
import { AccountRepository, UsersRepository } from '@app/data-access';

@Injectable()
export class UsersService {
  constructor(
    private readonly usersRepo: UsersRepository,
    private readonly accounts: AccountRepository,
  ) {}

  getMe(userId: string) {
    return this.usersRepo.findUserOrThrow(userId);
  }

  updateMe(
    userId: string,
    updates: {
      full_name?: string;
      phone?: string;
      locale?: 'en' | 'ne';
      payout_currency?: 'NPR' | 'USD' | 'INR';
    },
  ) {
    return this.usersRepo.updateProfile(userId, updates);
  }

  setLocale(userId: string, locale: 'en' | 'ne') {
    return this.usersRepo.updateProfile(userId, { locale });
  }

  setPayoutCurrency(userId: string, payout_currency: 'NPR' | 'USD' | 'INR') {
    return this.usersRepo.updateProfile(userId, { payout_currency });
  }

  /** Legacy route; same 7-day-grace flow as POST /v1/account-delete-request. */
  requestDeletion(userId: string) {
    return this.accounts.requestDeletion(userId);
  }

  cancelDeletion(userId: string) {
    return this.accounts.cancelDeletion(userId);
  }

  getPublicConfig() {
    return this.usersRepo.getPublicConfig();
  }
}
