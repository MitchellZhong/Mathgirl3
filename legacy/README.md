# 旧版本：本地服务器聊天室

这是之前的版本：Express + Socket.IO + SQLite，支持邮箱验证码注册、密码登录、好友、群聊、Markdown 和图片上传。
现在的主版本已经改为纯 GitHub 方案（见仓库根目录的 README），这里保留代码以便需要时使用。

## 运行

需要 Node.js 20 或更高版本。

```bash
cd legacy
npm install
cp .env.example .env     # 按需修改，配置 SMTP 后验证码才会真正发出
node --env-file=.env server/index.js
```

- 本机访问：http://localhost:3000
- 局域网访问：http://<本机内网 IP>:3000

未配置 SMTP 时，验证码会打印在服务端终端日志里。

## 部署

- `Dockerfile`：后端镜像
- `render.yaml`：Render Blueprint（`rootDir: legacy`，需要付费磁盘保存数据）

数据保存在 `DATA_DIR`（默认 `legacy/data/`）中：数据库、上传的图片、签名密钥。

## 测试

```bash
npm test
```
