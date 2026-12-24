FROM node:22-alpine

WORKDIR /app
RUN apk add --no-cache curl

COPY package.json ./
RUN npm install --no-fund --no-audit

COPY bot.mjs .

ENV NODE_ENV=production
CMD ["node", "bot.mjs"]
