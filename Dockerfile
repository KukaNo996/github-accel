# 独立部署镜像：单进程 Node 服务 + 内置 SQLite，无外部依赖
FROM node:22-alpine

WORKDIR /app

# 只复制运行所需文件；数据目录通过卷持久化，不进入镜像
COPY package.json ./
COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY scripts ./scripts
COPY seed ./seed
COPY backups ./backups
COPY moderation.json ./

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data \
    NODE_OPTIONS=--experimental-sqlite

RUN mkdir -p /app/data

EXPOSE 3000
CMD ["node", "--experimental-sqlite", "server.js"]
