export interface SendEmailPayload {
  email: string;
  subject: string;
  template: string;
  from?: string | { name: string; email: string };
}

export interface IEmailService {
  sendEmail(payload: SendEmailPayload): Promise<string>;
}
