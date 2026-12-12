import { JwtService } from '@nestjs/jwt';
import { ErrorCode } from '../enums/error-code.enum';
import { AppException } from '../exceptions/app.exception';

export async function decodeJwtToken<T extends object = Record<string, any>>(
  token: string,
  secret: string,
): Promise<T> {
  try {
    const jwt = new JwtService();
    return await jwt.verifyAsync<T>(token, { secret });
  } catch (err: any) {
    if (err?.name === 'TokenExpiredError') {
      throw new AppException(ErrorCode.AUTH_TOKEN_EXPIRED);
    }
    throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS);
  }
}
