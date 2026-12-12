import { HttpService } from '@nestjs/axios';
import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { GOOGLE_TOKEN_INFO_URL, GOOGLE_TOKEN_ISSUERS } from '../config/config.constants';
import { GoogleAuthConfig } from '../config/config.options';
import { VerifyGoogleIdTokenResponse } from '../interfaces/google/verify-idtoken';

@Injectable()
export class GoogleAuthService {
  constructor(private readonly httpService: HttpService) {}

  /** Verifies a Google OAuth/Sign-In ID token against Google tokeninfo and configured client IDs. */
  async getGoogleDetail(
    idToken: string,
    googleAuthConfig: GoogleAuthConfig,
  ): Promise<VerifyGoogleIdTokenResponse> {
    if (!idToken) {
      throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS, 'Google id_token is required.');
    }

    try {
      const response = await this.httpService.axiosRef.get<VerifyGoogleIdTokenResponse>(
        GOOGLE_TOKEN_INFO_URL,
        { params: { id_token: idToken } },
      );

      const data = response.data;
      const nowSec = Math.floor(Date.now() / 1000);

      if (!data?.iss || !GOOGLE_TOKEN_ISSUERS.includes(data.iss)) {
        throw new AppException(ErrorCode.AUTH_INVALID_CREDENTIALS, 'Invalid Google token issuer.');
      }

      if (
        googleAuthConfig.googleClientId.length > 0 &&
        !googleAuthConfig.googleClientId.includes(data.aud)
      ) {
        throw new AppException(
          ErrorCode.AUTH_INVALID_CREDENTIALS,
          'Google token audience mismatch.',
        );
      }

      if (nowSec > parseInt(data.exp, 10)) {
        throw new AppException(ErrorCode.AUTH_TOKEN_EXPIRED, 'Google token has expired.');
      }

      const verified = data.email_verified === true || data.email_verified === 'true';
      if (!verified || !data.email) {
        throw new AppException(
          ErrorCode.AUTH_EMAIL_UNVERIFIED,
          'Google account email is not verified.',
        );
      }

      return data;
    } catch (err: any) {
      if (err instanceof AppException) {
        throw err;
      }
      throw new AppException(
        ErrorCode.AUTH_INVALID_CREDENTIALS,
        err?.response?.data?.error_description || err?.message || 'Failed to verify Google token.',
      );
    }
  }
}
