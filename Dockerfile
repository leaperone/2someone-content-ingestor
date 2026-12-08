FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY config ./config
COPY src ./src

ENV NODE_ENV=production
ENV NODE_USE_ENV_PROXY=1

USER node

CMD ["node", "src/daemon.mjs"]
