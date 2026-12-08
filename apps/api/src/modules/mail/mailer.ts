import nodemailer from 'nodemailer';
import type { Config } from '../../config/env.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

/** The one seam for outgoing mail: production wraps SMTP, tests hand in a function that records. Rejects when the mail could not be sent. */
export type SendMail = (message: MailMessage) => Promise<void>;

/** Plain SMTP through nodemailer, or undefined when SMTP_HOST is unset (then there is no mail, and self-registration is off). */
export function createSmtpSender(config: Config): SendMail | undefined {
  if (!config.SMTP_HOST) return undefined;
  const transport = nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE,
    ...(config.SMTP_USER && { auth: { user: config.SMTP_USER, pass: config.SMTP_PASS } }),
    // A mail server that does not answer must not hold a request or a worker slot for ever.
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 10_000,
  });
  return async (m) => {
    await transport.sendMail({
      from: config.MAIL_FROM,
      to: m.to,
      subject: m.subject,
      text: m.text,
    });
  };
}
