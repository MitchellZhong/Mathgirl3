'use strict';

const { Server } = require('socket.io');
const { userFromCookieHeader } = require('./auth');

// 每个用户一个房间 user:<id>，消息与刷新通知都推送到成员的用户房间
function createRealtime(httpServer, { db }) {
  const io = new Server(httpServer, { serveClient: true });

  io.use((socket, next) => {
    const user = userFromCookieHeader(db, socket.request.headers.cookie);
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
