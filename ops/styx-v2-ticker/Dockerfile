FROM node:22-alpine
WORKDIR /app
COPY dist/ticker.mjs ./ticker.mjs
ENV NODE_ENV=production
USER node
CMD ["node", "--max-old-space-size=160", "ticker.mjs"]
