import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { SupabaseService } from '@app/supabase/supabase.service';
import { AUDIT_ACTION_KEY, AuditMetadata, AuthenticatedUser } from '../decorators/auth.decorators';

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly supabase: SupabaseService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const meta = this.reflector.getAllAndOverride<AuditMetadata>(AUDIT_ACTION_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!meta || context.getType() !== 'http') {
      return next.handle();
    }

    const req = context
      .switchToHttp()
      .getRequest<Request & { user?: AuthenticatedUser; requestId?: string }>();

    return next.handle().pipe(
      tap(async (result) => {
        if (!req.user?.id) return;
        const resourceId = req.params?.id || req.params?.userId || null;

        await this.supabase.admin.from('audit_logs').insert({
          actor_id: req.user.id,
          action: meta.action,
          resource_type: meta.resourceType,
          resource_id: resourceId,
          after_state: (result && typeof result === 'object' ? result : { value: result }) as any,
          ip: req.ip || null,
          request_id: req.requestId || null,
        });
      }),
    );
  }
}
