import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const SMS_SENDER = Symbol('SMS_SENDER');

/**
 * SMS vendor boundary. Vendor is TBD (Sparrow SMS / Aakash SMS / Twilio).
 * To add one: implement this interface, then select it in smsSenderProvider by SMS_PROVIDER.
 */
export interface SmsSender {
  readonly name: string;
  /** True only for the stub: lets non-production responses echo the OTP for testing. */
  readonly isStub: boolean;
  send(to: string, message: string): Promise<void>;
}

/** Logs instead of sending. Never echoes codes when APP_ENV=production (see KycService). */
@Injectable()
export class StubSmsSender implements SmsSender {
  readonly name = 'stub';
  readonly isStub = true;
  private readonly logger = new Logger(StubSmsSender.name);

  async send(to: string, message: string): Promise<void> {
    this.logger.warn(
      `[SMS stub] to ${to.slice(0, 3)}*****${to.slice(-2)}: ${message.replace(/\d{6}/, '******')}`,
    );
  }
}

export const smsSenderProvider = {
  provide: SMS_SENDER,
  inject: [ConfigService],
  useFactory: (config: ConfigService): SmsSender => {
    const provider = config.get<string>('SMS_PROVIDER') || 'stub';
    if (provider !== 'stub') {
      new Logger('SmsSender').error(
        `SMS_PROVIDER=${provider} is not implemented yet; falling back to stub (no SMS is sent).`,
      );
    }
    return new StubSmsSender();
  },
};
