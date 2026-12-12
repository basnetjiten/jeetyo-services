import { BadRequestException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../enums/error-code.enum';
import { AppException } from '../exceptions/app.exception';
import { AllExceptionsFilter } from './all-exceptions.filter';

describe('AllExceptionsFilter', () => {
  const createHost = () => {
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const req = { requestId: 'req-123' };
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status }),
        getRequest: () => req,
      }),
    } as any;
    return { host, status, json };
  };

  it('serializes AppException into bilingual Jeetyo error envelope', () => {
    const filter = new AllExceptionsFilter();
    const { host, status, json } = createHost();

    filter.catch(new AppException(ErrorCode.INSUFFICIENT_BALANCE, 'Not enough coins'), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        data: null,
        error: expect.objectContaining({
          code: ErrorCode.INSUFFICIENT_BALANCE,
          message: 'Not enough coins',
          message_ne: expect.any(String),
        }),
        meta: expect.objectContaining({ request_id: 'req-123' }),
      }),
    );
  });

  it('maps BadRequestException validation errors to VALIDATION_ERROR', () => {
    const filter = new AllExceptionsFilter();
    const { host, status, json } = createHost();

    filter.catch(new BadRequestException(['email must be an email']), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'email must be an email',
          details: { validation_errors: ['email must be an email'] },
        }),
      }),
    );
  });
});
