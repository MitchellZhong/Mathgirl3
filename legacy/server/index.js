'use strict';

const { loadConfig } = require('./config');
const { createApp } = require('./app');

const config = loadConfig();
const { httpServer, mailer, db } = createApp(config);

httpServer.listen(config.port, config.host, () => {
  console.log(`聊天室已启动：http://localhost:${config.port}`);
  console.log(`局域网访问：http://<本机内网IP>:${config.port}`);
  console.log(
    mailer.isConfigured
      ? `邮件：已配置 SMTP (${config.smtp.host})`
      : '邮件：未配置 SMTP，验证码将打印在服务端日志中（见 .env.example）'
  );
  console.log(`数据目录：${config.dataDir}`);
});

const shutdown = () => {
  httpServer.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
