'use strict';

// 生成可以独立部署的静态前端到 site/ 目录（用于 GitHub Pages）。
// 环境变量 CHAT_API_BASE：后端地址，例如 https://chat-api.example.com（不要以 / 结尾）
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'site');

const apiBase = (process.env.CHAT_API_BASE || '').trim().replace(/\/+$/, '');
if (apiBase && !/^https:\/\//.test(apiBase) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(apiBase)) {
  console.error('CHAT_API_BASE 必须以 https:// 开头（本机测试可用 http://127.0.0.1:端口）');
  process.exit(1);
}
if (!apiBase) {
  console.warn('警告：未设置 CHAT_API_BASE，站点将尝试同源访问后端，部署到 GitHub Pages 时将无法登录。');
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'vendor'), { recursive: true });

// 站点源文件
for (const f of ['index.html', 'app.js', 'style.css']) {
  fs.copyFileSync(path.join(ROOT, 'public', f), path.join(OUT, f));
}

// 第三方库（与服务端 /vendor 路由保持一致）
const vendor = {
  'marked.js': 'node_modules/marked/lib/marked.umd.js',
  'purify.js': 'node_modules/dompurify/dist/purify.min.js',
  'socket.io.js': 'node_modules/socket.io/client-dist/socket.io.min.js',
};
for (const [dst, src] of Object.entries(vendor)) {
  fs.copyFileSync(path.join(ROOT, src), path.join(OUT, 'vendor', dst));
}

fs.writeFileSync(
  path.join(OUT, 'config.js'),
  `// 由 scripts/build-web.js 生成\nwindow.CHAT_CONFIG = { apiBase: ${JSON.stringify(apiBase)} };\n`
);
// GitHub Pages 不要用 Jekyll 处理文件
fs.writeFileSync(path.join(OUT, '.nojekyll'), '');

console.log(`站点已生成：${OUT}（后端地址：${apiBase || '同源'}）`);
