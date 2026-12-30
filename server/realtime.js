'use strict';

const { Server } = require('socket.io');
const { userFromToken, tokenFromHeaders } = require('./auth');

// 每个用户一个房间 user:<id>，消息与刷新通知都推送到成员的用户房间
function createRealtime(httpServer, { db, config }) {
  const io = new Server(httpServer, {
    serveClient: false,
    cors: config.corsOrigins.length ? { origin: config.corsOrigins, credentials: true } : undefined,
  });

  io.use((socket, next) => {
    // 跨域时前端通过 handshake.auth.token 传递；同源时也可以用 Cookie
    const token = socket.handshake.auth?.token || tokenFromHeaders(socket.request.headers);
    const user = userFromToken(db, token);
    if (!user) return next(new Error('unauthorized'));
    socket.data.user = user;
    next();
  });

  io.on('connection', (socket) => {
    socket.join(`user:${socket.data.user.id}`);
  });

  const notify = (userId, event, payload) => {
    io.to(`user:${userId}`).emit(event, payload);
  };

  return { io, notify };
}

module.exports = { createRealtime };
