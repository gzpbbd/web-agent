import nodemailer from "nodemailer";
import type { AdminEnv } from "../env.ts";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface MailSender {
  /** true = 真的发出去了（配置了 SMTP）；false = dev 模式（只打日志，验证码由接口回显）。 */
  readonly real: boolean;
  send(message: MailMessage): Promise<void>;
}

/**
 * 有 SMTP 配置就用 nodemailer 真发邮件；没有时退化为 dev 模式：
 * 把邮件内容打到日志里，验证码由接口（devCode）回显给本地前端。
 */
export function createMailSender(
  smtp: AdminEnv["smtp"],
  log: (line: string) => void = (line) => console.log(line),
): MailSender {
  if (!smtp) {
    return {
      real: false,
      async send(message) {
        log(`[mail:dev] to=${message.to} subject=${message.subject}\n${message.text}`);
      },
    };
  }
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? "" } : undefined,
  });
  return {
    real: true,
    async send(message) {
      await transport.sendMail({
        from: smtp.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
      });
    },
  };
}