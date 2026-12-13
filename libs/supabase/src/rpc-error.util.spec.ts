import { HttpStatus } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { mapSupabaseError } from './rpc-error.util';

describe('mapSupabaseError', () => {
  it('maps Postgres RPC exception prefixes to typed AppException', () => {
    const err = mapSupabaseError({
      message: 'INSUFFICIENT_BALANCE: available 1200 < required 5000',
    });

    expect(err.code).toBe(ErrorCode.INSUFFICIENT_BALANCE);
    expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(err.message).toBe('available 1200 < required 5000');
    expect(err.messageNe).toBeTruthy();
  });

  it('maps KYC_REQUIRED and DAILY_CAP_REACHED correctly', () => {
    const kycErr = mapSupabaseError({ message: 'KYC_REQUIRED: verify KYC first' });
    expect(kycErr.code).toBe(ErrorCode.KYC_REQUIRED);
    expect(kycErr.getStatus()).toBe(HttpStatus.FORBIDDEN);

    const capErr = mapSupabaseError({ message: 'DAILY_CAP_REACHED: max 5 spins reached' });
    expect(capErr.code).toBe(ErrorCode.DAILY_CAP_REACHED);
    expect(capErr.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
  });

  it('maps gameplay cooldown errors with server-computed remaining seconds', () => {
    const err = mapSupabaseError({ message: 'GAME_COOLDOWN_ACTIVE: wait_seconds=245' });

    expect(err.code).toBe('GAME_COOLDOWN_ACTIVE');
    expect(err.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(err.details).toEqual({ remaining_wait_seconds: 245 });
  });

  it('maps unique constraint code 23505 to DUPLICATE_TX', () => {
    const err = mapSupabaseError({ code: '23505', message: 'duplicate key value' });
    expect(err.code).toBe(ErrorCode.DUPLICATE_TX);
    expect(err.getStatus()).toBe(HttpStatus.CONFLICT);
  });
});
