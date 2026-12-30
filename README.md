# Mathgirl3 聊天室（纯 GitHub 版）

网页聊天室，**完全运行在 GitHub 上**：

- 网站：GitHub Pages（纯静态页面，没有服务器）
- 数据：这个仓库的 **Issues 和评论**（每个会话是一个 Issue，每条消息是一条评论）
- 登录：GitHub 个人访问令牌（PAT）
- 访问：浏览器直接调用 `api.github.com`

不需要本地服务器，也不需要部署后端。旧的本地服务器版本保留在 [`legacy/`](legacy/README.md)。

## 功能

- **登录**：粘贴 GitHub 令牌登录。用户名就是你的 GitHub 用户名，头像也来自 GitHub。
- **好友**：输入对方的 GitHub 用户名发送申请。对方会收到 GitHub 通知，在评论里回复 `[accept]` 同意，或 `[reject]` 拒绝。
- **私聊**：好友之间可以聊天。
- **群聊**：创建群聊，邀请好友。被邀请的人点击“加入”后才能进群。群成员可以退出群聊。
- **Markdown**：标题、加粗、列表、代码块、表格、链接等。输出经过 DOMPurify 净化。
- **图片**：插入 `https://` 图片链接（外部图床）。不支持直接上传文件。
- **未读提醒**：会话列表显示未读数，当前会话每 5 秒刷新，会话列表每 60 秒刷新。

## 使用方法

### 1. 开启 GitHub Pages

仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。

### 2. 合并到 main

合并后，`.github/workflows/pages.yml` 会把 `web/` 目录发布到
`https://mitchellzhong.github.io/Mathgirl3/`。

### 3. 生成令牌并登录

打开网站，点击登录页的“点这里生成令牌”。链接已经预选了 `public_repo` 权限，直接生成即可。把以 `ghp_` 开头的令牌粘贴进去登录。

令牌只保存在你自己的浏览器里（localStorage）。请不要在公共电脑上使用，用完退出登录。

## 数据是怎么存的

| 内容 | 存在哪里 |
| --- | --- |
| 好友申请 / 私聊 | 一个 Issue，标题以 `chat-app` 开头，正文末尾有 `<!--chat-app:{...}-->` 元数据 |
| 群聊 | 一个 Issue，元数据里有群名和群主 |
| 消息 | Issue 下的评论 |
| 同意 / 拒绝 / 邀请 / 加入 / 退出 | 评论，内容是 `[accept]`、`[reject]`、`[invite] @用户名`、`[join]`、`[leave]` |

权限通过**评论的作者**判断。GitHub 保证评论作者就是登录用户，所以别人无法冒充你同意好友申请，或者替你加入群聊。解析规则见 [`web/logic.js`](web/logic.js)，有单元测试覆盖（`tests/logic.test.js`）。

## 限制（请先看）

- **所有消息都是公开的。** 仓库是公开的，任何人都能在 GitHub 上看到所有私聊和群聊内容。这个聊天室不适合聊隐私内容。
- **没有邮箱注册、验证码和密码登录。** 纯静态网站没有服务器，无法发邮件，也无法安全保存密码。
- **不是实时推送。** 新消息最多约 5 秒后出现，会话列表最多约 1 分钟后更新。
- **受 GitHub API 限流。** 每个令牌每小时 5000 次请求，接近上限时会暂停并提示。
- **搜索索引有延迟。** 新建的好友申请或群聊，对方可能要过几十秒才能在列表中看到。
- **不能撤回、删除消息，不能删除好友。** GitHub 评论只能由作者编辑或删除，本页面没有提供这些操作。
- **图片需要外部链接。** GitHub 的 API 不允许把图片直接上传到评论里。
- **使用条款。** 把 GitHub 当作聊天后端，可能不符合 GitHub 服务条款中关于自动化使用的规定，请先阅读条款再决定是否使用。

## 配置

[`web/config.js`](web/config.js) 里指定存放数据的仓库：

```js
window.CHAT_CONFIG = { owner: 'MitchellZhong', repo: 'Mathgirl3', apiBase: 'https://api.github.com' };
```

把 `owner` 和 `repo` 改成你自己的仓库，就可以部署你自己的聊天室。

## 本地预览

```bash
python3 -m http.server 8080 -d web
# 打开 http://localhost:8080
```

`api.github.com` 允许跨域，所以本地预览也能直接使用真实仓库。

## 目录结构

```
web/                    前端（纯静态，无构建步骤）
  index.html app.js style.css
  logic.js              数据模型：元数据、命令、好友与群成员计算
  config.js             仓库配置
  vendor/               marked（Markdown）、DOMPurify（净化）
tests/logic.test.js     数据模型单元测试（npm test）
.github/workflows/      pages.yml 发布 web/；ci.yml 运行测试
legacy/                 旧版本：本地/云服务器 + SQLite（见 legacy/README.md）
```

## 测试

```bash
npm test                 # 数据模型单元测试
npm run test:legacy      # 旧版本接口测试
```
