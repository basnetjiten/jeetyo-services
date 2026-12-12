import { DynamicModule, Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EmailService } from './email.service';
import { NodeMailerService } from './nodemailer.service';
import { PostmarkService } from './postmark.service';
import { ResendService } from './resend.service';

@Global()
@Module({})
export class EmailModule {
  static forRoot(): DynamicModule {
    return {
      module: EmailModule,
      imports: [ConfigModule],
      providers: [
        {
          provide: 'EmailService',
          useFactory: (configService: ConfigService) => {
            const provider = configService.get<string>('EMAIL_PROVIDER') || 'nodemailer';
            switch (provider) {
              case 'postmark':
                return new PostmarkService(configService);
              case 'resend':
                return new ResendService(configService);
              case 'nodemailer':
              default:
                return new NodeMailerService(configService);
            }
          },
          inject: [ConfigService],
        },
        EmailService,
      ],
      exports: ['EmailService', EmailService],
    };
  }
}
