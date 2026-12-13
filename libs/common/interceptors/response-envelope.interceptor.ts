import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { SKIP_ENVELOPE_KEY } from '../decorators/auth.decorators';

export interface EnvelopeMeta {
  request_id: string;
  server_time: string;
}

export interface ApiEnvelope<T> {
  success: boolean;
  data: T | null;
  error: {
    code: string;
    message: string;
    message_ne: string;
    details?: unknown;
  } | null;
  meta: EnvelopeMeta;
}

@Injectable()
export class ResponseEnvelopeInterceptor<T> implements NestInterceptor<T, ApiEnvelope<T> | T> {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler<T>): Observable<ApiEnvelope<T> | T> {
    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_ENVELOPE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip || context.getType() !== 'http') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest<{ requestId?: string }>();
    const res = context.switchToHttp().getResponse<{ statusCode?: number; status?: (code: number) => unknown }>();

    return next.handle().pipe(
      map((data) => {
        // Every success is 200 with the envelope body (Nest answers POST with
        // 201 by default); clients check `success`, not the status code.
        normalizeSuccessStatus(res);
        if (
          data &&
          typeof data === 'object' &&
          'success' in data &&
          'meta' in data &&
          'error' in data
        ) {
          return data;
        }

        return {
          success: true,
          data: (data === undefined ? null : data) as T | null,
          error: null,
          meta: {
            request_id: req?.requestId || 'unknown',
            server_time: new Date().toISOString(),
          },
        };
      }),
    );
  }
}

/** Sets any 2xx status (201 Created, 202, 204) to 200. */
export function normalizeSuccessStatus(res: { statusCode?: number; status?: (code: number) => unknown } | undefined): void {
  const code = res?.statusCode;
  if (code !== undefined && code !== 200 && code >= 200 && code < 300) {
    res?.status?.(200);
  }
}
