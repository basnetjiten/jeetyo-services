import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const ROLES_KEY = 'roles';
export const Roles = (...roles: string[]) => SetMetadata(ROLES_KEY, roles);

export const IDEMPOTENT_KEY = 'isIdempotent';
export const Idempotent = (required = true) => SetMetadata(IDEMPOTENT_KEY, required);

export const SKIP_ENVELOPE_KEY = 'skipEnvelope';
export const SkipEnvelope = () => SetMetadata(SKIP_ENVELOPE_KEY, true);

export const AUDIT_ACTION_KEY = 'auditAction';
export interface AuditMetadata {
  action: string;
  resourceType: string;
}
export const Audited = (action: string, resourceType: string) =>
  SetMetadata(AUDIT_ACTION_KEY, { action, resourceType } satisfies AuditMetadata);

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: 'user' | 'moderator' | 'admin' | 'super_admin';
  status: 'active' | 'suspended' | 'banned' | 'pending_deletion';
  kycStatus: 'not_submitted' | 'pending' | 'verified' | 'rejected';
  locale: 'en' | 'ne';
  jti?: string;
  deviceId?: string;
  accessToken: string;
}

export const CurrentUser = createParamDecorator(
  (field: keyof AuthenticatedUser | undefined, ctx: ExecutionContext) => {
    const req = ctx.switchToHttp().getRequest();
    const user = req.user as AuthenticatedUser | undefined;
    if (!user) return undefined;
    return field ? user[field] : user;
  },
);
