# Mathgirl3 聊天室

网页聊天软件：可以在本机或局域网内运行，也可以把前端放到 GitHub Pages、后端部署到云平台，通过网站访问。

## 功能

- **邮箱 + 密码登录**，注册需要**邮箱验证码**（10 分钟有效，错误 5 次后需重新获取，60 秒内只能发送一次）
- 找回密码（同样通过邮箱验证码重置，重置后旧登录全部失效）
- **昵称**：注册只需要一个昵称，可重复；好友通过每个账号唯一的 **8 位用户 ID** 添加
- **好友申请**：输入对方 ID → 对方在“通讯录 → 新的朋友”中同意或拒绝
- **私聊**：好友之间自动创建私聊会话（只能与好友私聊）
- **群聊**：创建群聊并邀请好友、查看成员、退出群聊（群主退群时自动转给最早加入的成员）
- **Markdown**：支持标题、加粗、列表、代码块、表格、链接等（输出经过 DOMPurify 净化，防止 XSS）
- **图片**：点击“图片”按钮选择，或直接粘贴截图；支持 PNG / JPG / GIF / WEBP，单张最大 10MB，图片链接为随机地址，不公开列表
- **实时**：基于 Socket.IO，新消息即时推送，未读消息显示角标

## 运行（本机）

需要 Node.js 20 或更高版本（推荐 22 LTS）。

```bash
npm install
cp .env.example .env     # 按需修改，尤其是 SMTP 邮件配置
node --env-file=.env server/index.js
```

启动后：

- 本机访问：http://localhost:3000
- 局域网其他设备访问：http://<本机内网 IP>:3000（例如 http://192.168.1.10:3000）
  - Windows 防火墙需要允许 Node.js 的入站连接

### 配置邮箱（SMTP）

注册和找回密码需要真实发送邮件。在 `.env` 中填写你的邮箱 SMTP 信息，例如 QQ 邮箱：

```
SMTP_HOST=smtp.qq.com
SMTP_PORT=465
SMTP_USER=你的QQ号@qq.com
SMTP_PASS=邮箱设置里生成的授权码（不是登录密码）
MAIL_FROM="聊天室 <你的QQ号@qq.com>"
```

**如果不配置 SMTP**，验证码不会真正发出，而是打印在服务端终端日志里（`[mail:dev] ... 验证码是：xxxxxx`），适合本机测试。

### 数据存放

所有运行数据都保存在 `data/` 目录（已加入 `.gitignore`）：

- `data/chat.db`：SQLite 数据库（用户、好友、群聊、消息）
- `data/uploads/`：上传的图片
- `data/secret.key`：签名密钥（未设置 `APP_SECRET` 时自动生成，请妥善保管，删除后所有人需要重新登录）

备份时复制整个 `data/` 目录即可。可通过 `DATA_DIR` 修改位置。

## 部署：前端 GitHub Pages + 后端独立部署

网站静态文件放在 GitHub Pages，后端（API、数据库、邮件、图片、实时消息）需要部署在能常驻运行的平台上。GitHub Pages 本身不能运行服务器。

### 1. 部署后端（Render 示例）

1. 在 Render 选择 **New → Blueprint**，连接本仓库，它会读取 `render.yaml` 并用 `Dockerfile` 构建。
2. 在服务的 Environment 中填写：
   - `CORS_ORIGINS`：前端地址，例如 `https://<你的GitHub用户名>.github.io`（不要以 `/` 结尾）
   - `SMTP_USER`、`SMTP_PASS`、`MAIL_FROM`：用于发送验证码的邮箱
3. 记下服务地址，例如 `https://mathgirl3-chat-api.onrender.com`。

注意：持久化磁盘（保存数据库和图片）需要付费实例（starter 及以上）。免费实例重启后数据会丢失。也可以部署到 Fly.io 等支持挂载卷的 Docker 平台，只要 `DATA_DIR` 指向持久化目录即可。

### 2. 配置前端并开启 GitHub Pages

1. 仓库 **Settings → Pages**：Source 选择 **GitHub Actions**。
2. 仓库 **Settings → Secrets and variables → Actions → Variables** 新建 `CHAT_API_BASE`，值为后端地址，例如 `https://mathgirl3-chat-api.onrender.com`。
3. 合并到 `main` 后，`.github/workflows/pages.yml` 会自动构建并发布站点，地址为 `https://<用户名>.github.io/<仓库名>/`。

前端在 `scripts/build-web.js` 中生成到 `site/` 目录，可在本机用 `CHAT_API_BASE=http://127.0.0.1:3100 node scripts/build-web.js` 预览。

### 工作原理

- 登录后服务器返回 token，前端保存在浏览器 localStorage，请求时放在 `Authorization: Bearer` 头里。跨域时浏览器（尤其是 Safari）会拦截第三方 Cookie，所以不依赖 Cookie。
- 后端通过 `CORS_ORIGINS` 只允许配置过的前端来源跨域访问。
- Socket.IO 连接时在握手的 `auth.token` 中传递 token。
- 图片使用 128 位随机文件名，链接公开可读（`<img>` 无法携带登录头）。知道链接的人才能看到图片，链接一旦泄露即可访问。

## 开发

```bash
npm run dev     # 文件变化时自动重启
npm test        # 运行接口测试（使用临时数据库，不影响正式数据）
```

## 目录结构

```
server/
  index.js      启动入口
  app.js        Express 应用组装
  config.js     环境变量与配置
  db.js         SQLite 表结构
  auth.js       验证码、注册、登录、会话
  social.js     好友、群聊、会话、消息接口
  uploads.js    图片上传（按文件头校验真实类型）
  realtime.js   Socket.IO 实时推送
  mail.js       邮件发送（SMTP 或控制台输出）
public/         前端源码（原生 JavaScript 单页应用，无需构建）
scripts/        build-web.js：生成可独立部署的 site/
.github/        GitHub Actions：测试与 Pages 部署
Dockerfile      后端镜像；render.yaml 为 Render 配置
tests/          接口测试
```

## 安全说明

- 密码使用 bcrypt 哈希存储；验证码只保存 HMAC 哈希
- 会话 Cookie 为 HttpOnly + SameSite=Lax（同源部署用）；跨域部署时使用 Bearer token，token 存在 localStorage，因此页面若被 XSS 攻击，token 可能被窃取，这是需要注意的取舍
- 后端必须通过 HTTPS 访问（GitHub Pages 是 HTTPS，混合内容会被浏览器拦截）；通过 HTTPS 时设置 `COOKIE_SECURE=true`
- Markdown 输出经过 DOMPurify 净化；外部图片链接不会自动加载（只显示本站上传的图片）
- 已部署到公网时，建议增加登录频率限制等防护
