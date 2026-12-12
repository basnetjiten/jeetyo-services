import { Inject, Injectable } from '@nestjs/common';
import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';
import { ConfigOptions } from '../config/config.options';
import { SocialAuthParams, SocialAuthProvider } from '../interfaces/social-auth.types';
import { MODULE_OPTIONS_TOKEN } from '../social-auth.module-definition';
import { GoogleAuthService } from './google-auth.service';

@Injectable()
export class SocialAuthService {
  constructor(
    @Inject(MODULE_OPTIONS_TOKEN)
    private readonly configOptions: ConfigOptions,
    private readonly googleAuthService: GoogleAuthService,
  ) {}

  async verifyToken(params: SocialAuthParams) {
    if (params.socialAuthProvider === SocialAuthProvider.google) {
      return this.googleAuthService.getGoogleDetail(params.idToken, {
        googleClientId: this.configOptions.googleClientId,
      });
    }
    throw new AppException(ErrorCode.VALIDATION_ERROR, 'Unsupported social auth provider.');
  }
}
