'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { ApiError, ah } = require('./http');

const EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const NAME_RE = /^[0-9a-f]{32}\.(png|jpg|gif|webp)$/;

// 根据文件头判断真实图片类型，不信任客户端声明的 MIME
function sniffImage(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 6 && buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

function createUploads({ config, requireAuth }) {
  fs.mkdirSync(config.uploadDir, { recursive: true });
  const router = require('express').Router();

  const upload = multer({
    storage: multer.diskStorage({
      destination: config.uploadDir,
      filename: (req, file, cb) => {
        const ext = EXT_BY_MIME[file.mimetype] || 'bin';
        cb(null, `${crypto.randomBytes(16).toString('hex')}.${ext}`);
      },
    }),
    limits: { fileSize: config.maxUploadBytes, files: 1 },
    fileFilter: (req, file, cb) => {
      if (!EXT_BY_MIME[file.mimetype]) return cb(new ApiError(400, '仅支持 PNG / JPG / GIF / WEBP 图片'));
      cb(null, true);
    },
  });

  router.post(
    '/api/uploads',
    requireAuth,
    (req, res, next) => upload.single('file')(req, res, (err) => (err ? next(err) : next())),
    ah((req, res) => {
      if (!req.file) throw new ApiError(400, '请选择图片');
      const fd = fs.openSync(req.file.path, 'r');
      const head = Buffer.alloc(12);
      fs.readSync(fd, head, 0, 12, 0);
      fs.closeSync(fd);
      const real = sniffImage(head);
      if (!real) {
        fs.unlinkSync(req.file.path);
        throw new ApiError(400, '文件不是有效的图片');
      }
      // 文件头类型与扩展名不一致时，以真实类型为准重命名
      const finalName = `${path.basename(req.file.filename, path.extname(req.file.filename))}.${real}`;
      if (finalName !== req.file.filename) {
        fs.renameSync(req.file.path, path.join(config.uploadDir, finalName));
      }
      res.status(201).json({ url: `/uploads/${finalName}` });
    })
  );

  // 图片文件名是 128 位随机数，只有拿到链接的人才能访问（<img> 无法携带登录头，所以不再要求登录）
  router.get('/uploads/:name', (req, res) => {
    if (!NAME_RE.test(req.params.name)) return res.status(404).end();
    const file = path.join(config.uploadDir, req.params.name);
    if (!fs.existsSync(file)) return res.status(404).end();
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(file);
  });

  return router;
}

module.exports = { createUploads, sniffImage };
