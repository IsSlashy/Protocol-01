# Base image pinned by digest (audit 2026-12-04, R-10, plan F2): the node:22-alpine index read from Docker Hub on
# 2026-12-04 at 12:05Z (Node 22.23.5; linux/amd64 sha256:12f54cafa58d0e96554ae05871e29663ff7241836377dc9a7916449b8adb062c).
# Move it on purpose, with the date; ops/styx-enveloppes-devnet/base-images.test.mjs pins it.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY worker.mjs server.mjs ./
ENV NODE_ENV=production
CMD ["node", "--max-old-space-size=320", "server.mjs"]
