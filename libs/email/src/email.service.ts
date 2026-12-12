import { Inject, Injectable, Logger } from '@nestjs/common';
import { RequestedFor } from '@app/common/enums/otp-request.enum';
import { IEmailService } from './email.service.interface';

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  constructor(@Inject('EmailService') private readonly emailService: IEmailService) {}

  async sendOtpEmail(params: {
    to: string;
    otp: string | number;
    slug: RequestedFor;
  }): Promise<boolean> {
    const subject = this.getDefaultSubject(params.slug);
    const html = this.buildOtpHtml(String(params.otp), subject);
    return this.sendHtmlEmail({ to: params.to, subject, html });
  }

  async sendHtmlEmail({
    to,
    subject,
    html,
    from,
  }: {
    to: string;
    subject: string;
    html: string;
    from?: string | { name: string; email: string };
  }): Promise<boolean> {
    try {
      await this.emailService.sendEmail({
        email: to,
        subject: subject.replace(/[\r\n]+/g, ' ').trim(),
        template: html,
        from,
      });
      return true;
    } catch (error: any) {
      this.logger.warn(`Failed to send email to ${to}: ${error?.message || error}`);
      return false;
    }
  }

  private getDefaultSubject(slug: RequestedFor): string {
    switch (slug) {
      case RequestedFor.forgot_password_otp:
        return 'Reset your password — Jeetyo';
      case RequestedFor.app_user_create_otp:
        return 'Verify your email — Jeetyo';
      case RequestedFor.app_login:
      default:
        return 'Your verification code — Jeetyo';
    }
  }

  private buildOtpHtml(otp: string, subject: string): string {
    const year = new Date().getFullYear();
    return `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:32px 16px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;border:1px solid #e2e8f0;overflow:hidden;">
    <tr>
      <td style="padding:24px;text-align:center;background:#2563eb;color:#ffffff;">
        <h1 style="margin:0;font-size:22px;font-weight:800;">Jeetyo</h1>
      </td>
    </tr>
    <tr>
      <td style="padding:32px 24px;text-align:center;">
        <h2 style="margin:0 0 12px;font-size:18px;color:#0f172a;">${subject}</h2>
        <p style="margin:0 0 24px;font-size:14px;color:#475569;">Use the verification code below (valid for 2 minutes):</p>
        <div style="background:#eff6ff;border:2px dashed #93c5fd;border-radius:12px;padding:18px;font-size:34px;font-weight:800;letter-spacing:8px;color:#2563eb;">
          ${otp}
        </div>
      </td>
    </tr>
    <tr>
      <td style="padding:16px;text-align:center;background:#f8fafc;color:#94a3b8;font-size:11px;">
        &copy; ${year} Jeetyo. Never share this verification code.
      </td>
    </tr>
  </table>
</body>
</html>`;
  }
}
