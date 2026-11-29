FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY worker.mjs server.mjs ./
ENV NODE_ENV=production
CMD ["node", "--max-old-space-size=320", "server.mjs"]
