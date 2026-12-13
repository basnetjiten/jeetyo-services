import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { ERROR_CATALOG, ErrorCode } from '../enums/error-code.enum';
import { AppException } from '../exceptions/app.exception';
import { mapHttpStatusToErrorCode, sanitizeErrorMessage } from '../utils/error-handler.util';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request & { requestId?: string }>();
    const requestId = req?.requestId || 'unknown';

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = ErrorCode.INTERNAL_ERROR;
    let message = ERROR_CATALOG[ErrorCode.INTERNAL_ERROR].message;
    let messageNe = ERROR_CATALOG[ErrorCode.INTERNAL_ERROR].messageNe;
    let details: unknown;

    if (exception instanceof AppException) {
      status = exception.getStatus();
      code = exception.code;
      message = sanitizeErrorMessage(exception.message, status);
      messageNe = exception.messageNe;
      details = exception.details;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      code = mapHttpStatusToErrorCode(status);
      const catalogEntry = ERROR_CATALOG[code];
      messageNe = catalogEntry.messageNe;

      const body = exception.getResponse();
      if (
        status === HttpStatus.BAD_REQUEST &&
        typeof body === 'object' &&
        body !== null &&
        'message' in body
      ) {
        const msgVal = (body as Record<string, unknown>).message;
        message = Array.isArray(msgVal) ? msgVal.join('; ') : String(msgVal);
        if (Array.isArray(msgVal)) {
          details = { validation_errors: msgVal };
        }
      } else {
        message = sanitizeErrorMessage(exception.message || catalogEntry.message, status);
      }
    } else if (exception instanceof Error) {
      this.logger.error(`[${requestId}] Unhandled error: ${exception.message}`, exception.stack);
      message = sanitizeErrorMessage(exception.message, status);
    } else {
      this.logger.error(`[${requestId}] Unknown exception thrown`, String(exception));
    }

    res.status(status).json({
      success: false,
      // Simplex (the Flutter app's network layer) shows `Message`, in the
      // language the app asks for with Accept-Language (en / ne).
      Message: prefersNepali(req) ? messageNe : message,
      data: null,
      error: {
        code,
        message,
        message_ne: messageNe,
        ...(details !== undefined ? { details } : {}),
      },
      meta: {
        request_id: requestId,
        server_time: new Date().toISOString(),
      },
    });
  }
}

/** True when the request's Accept-Language puts Nepali first. */
export function prefersNepali(req: { headers?: Record<string, unknown> } | undefined): boolean {
  const header = req?.headers?.['accept-language'];
  const value = Array.isArray(header) ? String(header[0] ?? '') : String(header ?? '');
  return value.trim().toLowerCase().startsWith('ne');
}
