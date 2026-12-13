import { normalizeSuccessStatus } from './response-envelope.interceptor';

describe('normalizeSuccessStatus', () => {
  interface FakeRes {
    statusCode: number;
    status: jest.Mock<void, [number]>;
  }
  const res = (statusCode: number): FakeRes => {
    const r: FakeRes = {
      statusCode,
      status: jest.fn((code: number): void => {
        r.statusCode = code;
      }),
    };
    return r;
  };

  it('turns 201/202/204 into 200', () => {
    for (const code of [201, 202, 204]) {
      const r = res(code);
      normalizeSuccessStatus(r);
      expect(r.statusCode).toBe(200);
    }
  });

  it('leaves 200 and errors alone', () => {
    for (const code of [200, 400, 500]) {
      const r = res(code);
      normalizeSuccessStatus(r);
      expect(r.status).not.toHaveBeenCalled();
    }
  });
});
