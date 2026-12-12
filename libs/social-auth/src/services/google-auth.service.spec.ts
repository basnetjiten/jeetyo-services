import { ErrorCode } from '@app/common/enums/error-code.enum';
import { GoogleAuthService } from './google-auth.service';

describe('GoogleAuthService', () => {
  const axiosGet = jest.fn();
  const httpService = { axiosRef: { get: axiosGet } } as any;
  const service = new GoogleAuthService(httpService);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const validPayload = () => ({
    iss: 'https://accounts.google.com',
    aud: 'client-id-1.apps.googleusercontent.com',
    sub: 'google-sub-123',
    email: 'user@gmail.com',
    email_verified: 'true',
    name: 'Jeetyo User',
    picture: 'https://example.com/avatar.png',
    iat: String(Math.floor(Date.now() / 1000) - 60),
    exp: String(Math.floor(Date.now() / 1000) + 3600),
  });

  it('verifies valid Google ID tokens matching configured client IDs', async () => {
    const payload = validPayload();
    axiosGet.mockResolvedValue({ data: payload });

    const result = await service.getGoogleDetail('valid-id-token', {
      googleClientId: ['client-id-1.apps.googleusercontent.com'],
    });

    expect(result).toEqual(payload);
    expect(axiosGet).toHaveBeenCalledWith(expect.stringContaining('tokeninfo'), {
      params: { id_token: 'valid-id-token' },
    });
  });

  it('rejects audience mismatch with AUTH_INVALID_CREDENTIALS', async () => {
    axiosGet.mockResolvedValue({ data: { ...validPayload(), aud: 'wrong-client-id' } });

    await expect(
      service.getGoogleDetail('id-token', {
        googleClientId: ['client-id-1.apps.googleusercontent.com'],
      }),
    ).rejects.toMatchObject({ code: ErrorCode.AUTH_INVALID_CREDENTIALS });
  });

  it('rejects expired tokens with AUTH_TOKEN_EXPIRED', async () => {
    axiosGet.mockResolvedValue({
      data: { ...validPayload(), exp: String(Math.floor(Date.now() / 1000) - 10) },
    });

    await expect(
      service.getGoogleDetail('expired-token', { googleClientId: [] }),
    ).rejects.toMatchObject({ code: ErrorCode.AUTH_TOKEN_EXPIRED });
  });

  it('rejects unverified Google email with AUTH_EMAIL_UNVERIFIED', async () => {
    axiosGet.mockResolvedValue({ data: { ...validPayload(), email_verified: 'false' } });

    await expect(
      service.getGoogleDetail('unverified-token', { googleClientId: [] }),
    ).rejects.toMatchObject({ code: ErrorCode.AUTH_EMAIL_UNVERIFIED });
  });
});
