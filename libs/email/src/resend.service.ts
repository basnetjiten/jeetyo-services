import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IEmailService, SendEmailPayload } from './email.service.interface';

@Injectable()
export class ResendService implements IEmailService {
  private readonly apiKey: string;

  constructor(private readonly configService: ConfigService) {
    this.apiKey = this.configService.get<string>('RESEND_API_KEY') || '';
    if (!this.apiKey) {
      throw new Error('RESEND_API_KEY is required when EMAIL_PROVIDER=resend');
    }
  }

  async sendEmail(payload: SendEmailPayload): Promise<string> {
    const fromName = this.configService.get<string>('EMAIL_FROM_NAME') || 'Jeetyo';
    const fromAddr = this.configService.get<string>('EMAIL_FROM_EMAIL') || 'noreply@jeetyo.app';
    const from =
      typeof payload.from === 'string'
        ? `${fromName} <${payload.from}>`
        : `${fromName} <${fromAddr}>`;

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [payload.email],
        subject: payload.subject,
        html: payload.template,
      }),
    });

    if (!res.ok) {
      throw new Error(`Resend API error: ${res.status} ${await res.text()}`);
    }
    const body = (await res.json()) as { id?: string };
    return body?.id || 'sent';
  }
}
