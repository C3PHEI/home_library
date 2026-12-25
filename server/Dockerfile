# API (Express)
FROM node:22-slim

ENV NODE_ENV=production PORT=3000 COVERS_DIR=/data/covers
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src

# Ein neues Volume übernimmt beim ersten Start diese Rechte
RUN mkdir -p /data/covers/tmp && chown -R node:node /data
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://localhost:3000/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
