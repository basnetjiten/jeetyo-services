import { HttpStatus } from '@nestjs/common';
import { ERROR_CATALOG, ErrorCode } from '../enums/error-code.enum';
import { mapHttpStatusToErrorCode, sanitizeErrorMessage } from './error-handler.util';

describe('error-handler.util', () => {
  describe('sanitizeErrorMessage', () => {
    it('masks 5xx error messages in production mode', () => {
      const msg = sanitizeErrorMessage('pg connection string leaked', 500, true);
      expect(msg).toBe(ERROR_CATALOG[ErrorCode.INTERNAL_ERROR].message);
    });

    it('preserves 4xx validation messages even in production mode', () => {
      const msg = sanitizeErrorMessage('email must be a valid email', 400, true);
      expect(msg).toBe('email must be a valid email');
    });

    it('preserves 5xx details in non-production environments', () => {
      const msg = sanitizeErrorMessage('raw debug info', 502, false);
      expect(msg).toBe('raw debug info');
    });
  });

  describe('mapHttpStatusToErrorCode', () => {
    it('maps HTTP statuses to Jeetyo ErrorCode values', () => {
      expect(mapHttpStatusToErrorCode(HttpStatus.BAD_REQUEST)).toBe(ErrorCode.VALIDATION_ERROR);
      expect(mapHttpStatusToErrorCode(HttpStatus.UNAUTHORIZED)).toBe(
        ErrorCode.AUTH_INVALID_CREDENTIALS,
      );
      expect(mapHttpStatusToErrorCode(HttpStatus.FORBIDDEN)).toBe(ErrorCode.FORBIDDEN);
      expect(mapHttpStatusToErrorCode(HttpStatus.NOT_FOUND)).toBe(ErrorCode.NOT_FOUND);
      expect(mapHttpStatusToErrorCode(HttpStatus.CONFLICT)).toBe(
        ErrorCode.INVALID_STATE_TRANSITION,
      );
      expect(mapHttpStatusToErrorCode(HttpStatus.TOO_MANY_REQUESTS)).toBe(ErrorCode.RATE_LIMITED);
      expect(mapHttpStatusToErrorCode(HttpStatus.INTERNAL_SERVER_ERROR)).toBe(
        ErrorCode.INTERNAL_ERROR,
      );
    });
  });
});
