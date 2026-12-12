import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { AuthenticationModule } from '@app/authentication';
import { SocialAuthModule } from '@app/social-auth';
import { AuthController } from './controllers/auth.controller';
import { AuthService } from './services/auth.service';
import { JwtStrategy } from './strategy/jwt.strategy';

@Module({
  imports: [
    PassportModule.register({ defaultStrategy: 'jwt' }),
    AuthenticationModule,
    SocialAuthModule.registerAsync({
      useFactory: (configService: ConfigService) => {
        const raw = configService.get<string>('GOOGLE_CLIENT_ID') || '';
        const googleClientId = raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        return { googleClientId };
      },
      inject: [ConfigService],
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, JwtStrategy],
  exports: [AuthService, PassportModule],
})
export class AuthModule {}
