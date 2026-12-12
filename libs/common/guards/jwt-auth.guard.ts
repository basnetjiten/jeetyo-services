import { ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from '../decorators/auth.decorators';
import { ErrorCode } from '../enums/error-code.enum';
import { AppException } from '../exceptions/app.exception';

/**
 * Global Passport JWT guard (AuthGuard('jwt') pattern).
 * Honors @Public() route metadata and maps JWT errors to Jeetyo ErrorCode envelopes.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) {
    super();
  }

  canActivate(context: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }
    return super.canActivate(context);
  }

  handleRequest<TUser = any>(err: any, user: TUser, info: any): TUser {
    if (err) {
      throw err instanceof AppException
        ? err
        : new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
    }
    if (info?.name === 'TokenExpiredError') {
      throw new AppException(ErrorCode.AUTH_TOKEN_EXPIRED);
    }
    if (!user) {
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
    }
    return user;
  }
}
