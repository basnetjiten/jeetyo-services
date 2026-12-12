import { HttpException, HttpStatus } from '@nestjs/common';
import { ERROR_CATALOG, ErrorCode } from '../enums/error-code.enum';

/**
 * Domain exception mapped automatically to the Playvia bilingual error envelope.
 */
export class AppException extends HttpException {
  public readonly code: ErrorCode;
  public readonly messageNe: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message?: string,
    details?: Record<string, unknown>,
    messageNe?: string,
    status?: HttpStatus,
  ) {
    const entry = ERROR_CATALOG[code] ?? ERROR_CATALOG[ErrorCode.INTERNAL_ERROR];
    const resolvedMessage = message || entry.message;
    const resolvedMessageNe = messageNe || entry.messageNe;
    const resolvedStatus = status ?? entry.status;

    super(
      {
        code,
        message: resolvedMessage,
        message_ne: resolvedMessageNe,
        details,
      },
      resolvedStatus,
    );

    this.code = code;
    this.messageNe = resolvedMessageNe;
    this.details = details;
  }
}
