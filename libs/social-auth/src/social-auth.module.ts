import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { GoogleAuthService } from './services/google-auth.service';
import { SocialAuthService } from './services/social-auth.service';
import { ConfigurableModuleClass } from './social-auth.module-definition';

@Module({
  imports: [HttpModule],
  providers: [GoogleAuthService, SocialAuthService],
  exports: [GoogleAuthService, SocialAuthService],
})
export class SocialAuthModule extends ConfigurableModuleClass {}
