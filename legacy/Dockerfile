# 后端镜像：用于 Render / Fly.io / 任意 Docker 主机
FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server ./server
COPY public ./public

# 数据库、图片、签名密钥都放在 /data，需要挂载持久化磁盘
RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 3000

CMD ["node", "server/index.js"]
