import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IEmailService, SendEmailPayload } from './email.service.interface';

@Injectable()
export class PostmarkService implements IEmailService {
  private readonly serverToken: string;

  constructor(private readonly configService: ConfigService) {
    this.serverToken = this.configService.get<string>('POSTMARK_SERVER_TOKEN') || '';
    if (!this.serverToken) {
      throw new Error('POSTMARK_SERVER_TOKEN is required when EMAIL_PROVIDER=postmark');
    }
  }

  async sendEmail(payload: SendEmailPayload): Promise<string> {
    const fromName = this.configService.get<string>('EMAIL_FROM_NAME') || 'Jeetyo';
    const fromAddr = this.configService.get<string>('EMAIL_FROM_EMAIL') || 'noreply@jeetyo.app';
    const from =
      typeof payload.from === 'string'
        ? `"${fromName}" <${payload.from}>`
        : `"${fromName}" <${fromAddr}>`;

    const res = await fetch('https://api.postmarkapp.com/email', {
      method: 'POST',
      headers: {
        'X-Postmark-Server-Token': this.serverToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        From: from,
        To: payload.email,
        Subject: payload.subject,
        HtmlBody: payload.template,
        MessageStream: 'outbound',
      }),
    });

    if (!res.ok) {
      throw new Error(`Postmark API error: ${res.status} ${await res.text()}`);
    }
    const body = (await res.json()) as { MessageID?: string };
    return body?.MessageID || 'sent';
  }
}
