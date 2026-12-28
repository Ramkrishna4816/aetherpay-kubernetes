FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/backend-core/package.json apps/backend-core/
COPY apps/frontend-vault/package.json apps/frontend-vault/
RUN npm ci --workspace=@aetherpay/backend-core --include-workspace-root=false
COPY apps/backend-core/tsconfig.json apps/backend-core/
COPY apps/backend-core/src apps/backend-core/src
RUN npm run build --workspace=@aetherpay/backend-core \
    && cp -R apps/backend-core/src/persistence/migrations apps/backend-core/dist/persistence/

FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/backend-core/package.json apps/backend-core/
COPY apps/frontend-vault/package.json apps/frontend-vault/
RUN npm ci --omit=dev --workspace=@aetherpay/backend-core --include-workspace-root=false

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies --chown=node:node /app/ ./
COPY --from=build --chown=node:node /app/apps/backend-core/dist ./apps/backend-core/dist
USER node
EXPOSE 3000
CMD ["node", "apps/backend-core/dist/main.js"]
