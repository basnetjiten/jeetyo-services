import { Reflector } from '@nestjs/core';
import { createHash } from 'crypto';
import { of, lastValueFrom } from 'rxjs';
import { ErrorCode } from '../enums/error-code.enum';
import { IdempotencyInterceptor } from './idempotency.interceptor';

describe('IdempotencyInterceptor', () => {
  const makeContext = (key: string | undefined, body: Record<string, unknown>) => {
    const setHeader = jest.fn();
    const status = jest.fn();
    const req = {
      method: 'POST',
      path: '/v1/withdrawals',
      route: { path: '/v1/withdrawals' },
      body,
      user: { id: 'user-1' },
      requestId: 'req-1',
      header: (name: string) => (name.toLowerCase() === 'idempotency-key' ? key : undefined),
    };
    const res = { statusCode: 201, setHeader, status };
    const ctx = {
      getType: () => 'http',
      getHandler: () => jest.fn(),
      getClass: () => jest.fn(),
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as any;
    return { ctx, setHeader, status };
  };

  it('replays cached response when Idempotency-Key and payload hash match', async () => {
    const payload = { coins_amount: 5000 };
    const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const cachedEnvelope = { success: true, data: { id: 'w-1' }, error: null, meta: {} };

    const maybeSingle = jest.fn().mockResolvedValue({
      data: {
        id: 'idem-1',
        request_hash: hash,
        status_code: 201,
        response_body: cachedEnvelope,
        is_processing: false,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });

    const supabase = {
      admin: {
        from: jest.fn().mockReturnValue({
          select: () => ({
            eq: () => ({ eq: () => ({ eq: () => ({ maybeSingle }) }) }),
          }),
        }),
      },
    } as any;

    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(true),
    } as unknown as Reflector;
    const interceptor = new IdempotencyInterceptor(reflector, supabase);

    const { ctx, setHeader, status } = makeContext('key-abc', payload);
    const handler = { handle: jest.fn(() => of({ id: 'should-not-run' })) };

    const obs$ = await interceptor.intercept(ctx, handler);
    const result = await lastValueFrom(obs$);

    expect(result).toEqual(cachedEnvelope);
    expect(handler.handle).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(201);
    expect(setHeader).toHaveBeenCalledWith('Idempotent-Replayed', 'true');
  });

  it('throws IDEMPOTENCY_KEY_REUSED when payload hash differs', async () => {
    const hash = createHash('sha256')
      .update(JSON.stringify({ coins_amount: 5000 }))
      .digest('hex');

    const maybeSingle = jest.fn().mockResolvedValue({
      data: {
        id: 'idem-1',
        request_hash: hash,
        status_code: 201,
        response_body: {},
        is_processing: false,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });

    const supabase = {
      admin: {
        from: jest.fn().mockReturnValue({
          select: () => ({
            eq: () => ({ eq: () => ({ eq: () => ({ maybeSingle }) }) }),
          }),
        }),
      },
    } as any;

    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(true),
    } as unknown as Reflector;
    const interceptor = new IdempotencyInterceptor(reflector, supabase);

    const { ctx } = makeContext('key-abc', { coins_amount: 9000 });
    const handler = { handle: jest.fn(() => of({})) };

    await expect(interceptor.intercept(ctx, handler)).rejects.toMatchObject({
      code: ErrorCode.IDEMPOTENCY_KEY_REUSED,
    });
  });
});
