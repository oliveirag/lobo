FROM node:22-slim AS build
WORKDIR /app
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/dist ./dist
# Prisma refuses to start again after a migration was cut off. These are safe to rerun, so clear that first.
# It fails when there is nothing to clear, which is fine.
# exec so node receives SIGTERM from Railway directly.
CMD ["sh", "-c", "for m in 20261223231500_module_choices 20261224190000_private_feeds 20261225070000_jira_sign_in 20261226040000_servers 20261226140000_server_removal; do npx prisma migrate resolve --rolled-back $m >/dev/null 2>&1; done; npx prisma migrate deploy && (node dist/deploy.js || echo 'command deploy failed, starting anyway') && exec node dist/index.js"]
