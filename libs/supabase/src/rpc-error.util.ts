import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';

const RPC_ERROR_PATTERN =
  /^(INVALID_AMOUNT|INSUFFICIENT_BALANCE|ALREADY_CLAIMED|DAILY_CAP_REACHED|GAME_COOLDOWN_ACTIVE|INVALID_STATE_TRANSITION|DUPLICATE_TX|KYC_REQUIRED|KYC_PENDING|KYC_REJECTED|ACCOUNT_BANNED|ACCOUNT_SUSPENDED|ACCOUNT_PENDING_DELETION|ACCOUNT_NOT_ACTIVE|NOT_FOUND|FORBIDDEN|VALIDATION_ERROR|MISSION_EXPIRED|NOT_STARTED|NOT_COMPLETED|INVALID_INCREMENT|INVALID_WEIGHT_CONFIG|INVALID_REFERRAL_CODE|SELF_REFERRAL|ALREADY_REFERRED|REFERRALS_DISABLED|WITHDRAWAL_IN_PROGRESS):\s*(.*)$/;

/** Maps PostgreSQL custom RPC exceptions and constraint codes to domain AppExceptions. */
export function mapSupabaseError(error: { code?: string; message?: string }): AppException {
  const msg = error?.message || 'Database error';
  const match = msg.match(RPC_ERROR_PATTERN);
  if (match) {
    const code = match[1] as ErrorCode;
    const wait = code === ErrorCode.GAME_COOLDOWN_ACTIVE
      ? Number(/wait_seconds=(\d+)/.exec(match[2])?.[1])
      : NaN;
    const details = Number.isFinite(wait) ? { remaining_wait_seconds: wait } : undefined;
    return new AppException(code, match[2] || undefined, details);
  }
  if (error?.code === '23505') {
    return new AppException(ErrorCode.DUPLICATE_TX, msg);
  }
  if (error?.code === '23514') {
    return new AppException(ErrorCode.VALIDATION_ERROR, msg);
  }
  return new AppException(ErrorCode.INTERNAL_ERROR, msg);
}
