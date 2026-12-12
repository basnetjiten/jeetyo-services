import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { IEmailService, SendEmailPayload } from './email.service.interface';

@Injectable()
export class NodeMailerService implements IEmailService {
  private readonly transporter: nodemailer.Transporter | null;

  constructor(private readonly configService: ConfigService) {
    const host = this.configService.get<string>('SMTP_HOST');
    if (host) {
      this.transporter = nodemailer.createTransport({
        host,
        port: Number(this.configService.get<number>('SMTP_PORT') || 587),
        secure: Number(this.configService.get<number>('SMTP_PORT') || 587) === 465,
        auth: {
          user: this.configService.get<string>('SMTP_USER') || '',
          pass: this.configService.get<string>('SMTP_PASS') || '',
        },
      });
    } else {
      // Dev/test JSON stream transport when no SMTP server is configured
      this.transporter = nodemailer.createTransport({ jsonTransport: true });
    }
  }

  async sendEmail(payload: SendEmailPayload): Promise<string> {
    const fromName = this.configService.get<string>('EMAIL_FROM_NAME') || 'Jeetyo';
    const fromAddr = this.configService.get<string>('EMAIL_FROM_EMAIL') || 'noreply@jeetyo.app';
    const from =
      typeof payload.from === 'string'
        ? `"${fromName}" <${payload.from}>`
        : payload.from
          ? `"${payload.from.name}" <${payload.from.email}>`
          : `"${fromName}" <${fromAddr}>`;

    const info = await this.transporter!.sendMail({
      from,
      to: payload.email,
      subject: payload.subject,
      html: payload.template,
    });
    return info?.messageId || 'sent';
  }
}
