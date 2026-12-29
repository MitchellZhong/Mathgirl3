'use strict';

const nodemailer = require('nodemailer');

// 发送验证码邮件。配置了 SMTP 就真实发送；未配置时把内容打印到服务端日志（开发模式）。
function createMailer(config) {
  const recent = []; // 最近发出的邮件（仅内存，用于测试与排查）
  let transport = null;

  if (config.smtp) {
    transport = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    });
  }

  return {
    recent,
    isConfigured: Boolean(transport),
    async send({ to, subject, text }) {
      recent.push({ to, subject, text, at: Date.now() });
      if (recent.length > 50) recent.shift();

      if (transport) {
        await transport.sendMail({ from: config.mailFrom, to, subject, text });
      } else {
        console.log(`[mail:dev] 未配置 SMTP，邮件未真正发送。收件人=${to} 主题=${subject}\n${text}`);
      }
    },
  };
}

module.exports = { createMailer };
