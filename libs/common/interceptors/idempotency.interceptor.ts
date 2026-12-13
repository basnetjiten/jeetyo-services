import {
  CallHandler,
  ExecutionContext,
  HttpStatus,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash } from 'crypto';
import { Request, Response } from 'express';
import { Observable, from, of } from 'rxjs';
import { catchError, switchMap } from 'rxjs/operators';
import { SupabaseService } from '@app/supabase/supabase.service';
import { AuthenticatedUser, IDEMPOTENT_KEY } from '../decorators/auth.decorators';
import { ErrorCode } from '../enums/error-code.enum';
import { AppException } from '../exceptions/app.exception';

const TTL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly supabase: SupabaseService,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const isIdempotent = this.reflector.getAllAndOverride<boolean>(IDEMPOTENT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!isIdempotent || context.getType() !== 'http') {
      return next.handle();
    }

    const req = context
      .switchToHttp()
      .getRequest<Request & { user?: AuthenticatedUser; requestId?: string }>();
    const res = context.switchToHttp().getResponse<Response>();

    const key = (req.header('idempotency-key') || '').trim();
    if (!key) {
      return next.handle();
    }

    const userId = req.user?.id;
    if (!userId) {
      return next.handle();
    }

    const endpoint = `${req.method}:${req.route?.path || req.path}`;
    const requestHash = createHash('sha256')
      .update(JSON.stringify(req.body ?? {}))
      .digest('hex');

    const { data: existing } = await this.supabase.admin
      .from('idempotency_keys')
      .select('id, request_hash, status_code, response_body, is_processing, expires_at')
      .eq('user_id', userId)
      .eq('endpoint', endpoint)
      .eq('idempotency_key', key)
      .maybeSingle();

    if (existing && new Date(existing.expires_at).getTime() > Date.now()) {
      if (existing.request_hash !== requestHash) {
        throw new AppException(ErrorCode.IDEMPOTENCY_KEY_REUSED);
      }
      if (existing.is_processing) {
        throw new AppException(
          ErrorCode.INVALID_STATE_TRANSITION,
          'A request with this Idempotency-Key is currently in progress.',
        );
      }
      const replayed = existing.status_code || HttpStatus.OK;
      // Successful replays are 200 like every other success (see ResponseEnvelopeInterceptor).
      res.status(replayed >= 200 && replayed < 300 ? HttpStatus.OK : replayed);
      res.setHeader('Idempotent-Replayed', 'true');
      return of(existing.response_body);
    }

    const expiresAt = new Date(Date.now() + TTL_MS).toISOString();
    if (existing) {
      await this.supabase.admin
        .from('idempotency_keys')
        .update({
          request_hash: requestHash,
          is_processing: true,
          response_body: null,
          expires_at: expiresAt,
        })
        .eq('id', existing.id);
    } else {
      const { error: insertError } = await this.supabase.admin.from('idempotency_keys').insert({
        user_id: userId,
        endpoint,
        idempotency_key: key,
        request_hash: requestHash,
        is_processing: true,
        expires_at: expiresAt,
      });

      if (insertError?.code === '23505') {
        throw new AppException(
          ErrorCode.INVALID_STATE_TRANSITION,
          'Duplicate concurrent request detected for this Idempotency-Key.',
        );
      }
    }

    return next.handle().pipe(
      switchMap((data) =>
        from(
          (async () => {
            const envelope = {
              success: true,
              data: data === undefined ? null : data,
              error: null,
              meta: {
                request_id: req.requestId || 'unknown',
                server_time: new Date().toISOString(),
              },
            };
            await this.supabase.admin
              .from('idempotency_keys')
              .update({
                is_processing: false,
                status_code: res.statusCode || HttpStatus.OK,
                response_body: envelope,
              })
              .eq('user_id', userId)
              .eq('endpoint', endpoint)
              .eq('idempotency_key', key);
            return data;
          })(),
        ),
      ),
      catchError(async (err) => {
        await this.supabase.admin
          .from('idempotency_keys')
          .delete()
          .eq('user_id', userId)
          .eq('endpoint', endpoint)
          .eq('idempotency_key', key);
        throw err;
      }),
    );
  }
}
