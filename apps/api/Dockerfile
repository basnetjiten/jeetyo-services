FROM node:22.23.5-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund

COPY . .

RUN npm run build:api && npm run build:cron
RUN npm prune --omit=dev

FROM node:22.23.5-alpine AS production

ENV NODE_ENV=production
WORKDIR /app

COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/supabase ./supabase

EXPOSE 3000

CMD ["node", "dist/apps/api/main"]
