import nodemailer, { type Transporter } from "nodemailer";
import type { MailConfig } from "./config.js";
import type { VerificationPurpose } from "./verification.js";

export interface VerificationMail {
  to: string;
  code: string;
  purpose: VerificationPurpose;
  minutes: number;
  siteName: string;
}

export interface MailSender {
  readonly configured: boolean;
  sendVerificationCode(message: VerificationMail): Promise<void>;
}

export class SmtpMailSender implements MailSender {
  readonly configured = true;
  private readonly transporter: Transporter;

  constructor(private readonly config: MailConfig) {
    this.transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      auth: config.user ? { user: config.user, pass: config.password } : undefined,
    });
  }

  async sendVerificationCode(message: VerificationMail): Promise<void> {
    const action =
      message.purpose === "register"
        ? "注册"
        : message.purpose === "email-change"
          ? "更换邮箱"
          : "找回密码";
    const subject = `${message.siteName} ${action}验证码`;
    const text = [
      `你的${action}验证码是 ${message.code}，${message.minutes} 分钟内有效。`,
      "如非本人操作，请忽略本邮件。",
    ].join("\n");

    await this.transporter.sendMail({
      from: this.config.from,
      to: message.to,
      subject,
      text,
    });
  }
}
