import { HttpStatus } from '@nestjs/common';
import { ERROR_CATALOG, ErrorCode } from '../enums/error-code.enum';

/** Sanitizes 500-level internal error messages in production while preserving intentional 4xx messages. */
export function sanitizeErrorMessage(
  message: string,
  statusCode: number,
  isProduction = process.env.NODE_ENV === 'production',
): string {
  if (!isProduction || statusCode < 500) {
    return message;
  }
  return ERROR_CATALOG[ErrorCode.INTERNAL_ERROR].message;
}

/** Resolves domain ErrorCode & bilingual messages from raw HTTP status codes cleanly. */
export function mapHttpStatusToErrorCode(status: number): ErrorCode {
  switch (status) {
    case HttpStatus.BAD_REQUEST:
      return ErrorCode.VALIDATION_ERROR;
    case HttpStatus.UNAUTHORIZED:
      return ErrorCode.AUTH_INVALID_CREDENTIALS;
    case HttpStatus.FORBIDDEN:
      return ErrorCode.FORBIDDEN;
    case HttpStatus.NOT_FOUND:
      return ErrorCode.NOT_FOUND;
    case HttpStatus.CONFLICT:
      return ErrorCode.INVALID_STATE_TRANSITION;
    case HttpStatus.TOO_MANY_REQUESTS:
      return ErrorCode.RATE_LIMITED;
    default:
      return ErrorCode.INTERNAL_ERROR;
  }
}
