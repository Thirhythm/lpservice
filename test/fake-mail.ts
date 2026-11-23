import type { MailSender, VerificationMail } from "../src/email.js";

export class FakeMailSender implements MailSender {
  readonly configured = true;
  readonly sent: VerificationMail[] = [];

  async sendVerificationCode(message: VerificationMail): Promise<void> {
    this.sent.push(message);
  }

  lastCode(to: string): string {
    const normalized = to.trim().toLowerCase();
    for (let index = this.sent.length - 1; index >= 0; index -= 1) {
      const message = this.sent[index];
      if (message && message.to === normalized) return message.code;
    }
    throw new Error(`no verification code was sent to ${to}`);
  }
}

// Test files run in isolated processes, so every harness can share one sender.
export const fakeMail = new FakeMailSender();
