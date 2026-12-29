# Compiling and installing are the same on every CPU, so those stages run natively during ARM64 builds.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/backend-core/package.json apps/backend-core/
COPY apps/frontend-vault/package.json apps/frontend-vault/
RUN npm ci --workspace=@aetherpay/backend-core --include-workspace-root=false
COPY apps/backend-core/tsconfig.json apps/backend-core/
COPY apps/backend-core/src apps/backend-core/src
RUN npm run build --workspace=@aetherpay/backend-core \
    && cp -R apps/backend-core/src/persistence/migrations apps/backend-core/dist/persistence/

FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/backend-core/package.json apps/backend-core/
COPY apps/frontend-vault/package.json apps/frontend-vault/
RUN npm ci --omit=dev --workspace=@aetherpay/backend-core --include-workspace-root=false \
    && if find node_modules -name '*.node' | grep -q .; then echo 'Native modules need a build per CPU.' >&2; exit 1; fi

FROM node:22-bookworm-slim AS runtime
# Package managers are not needed at run time and only add vulnerabilities.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV NODE_ENV=production HOST=0.0.0.0
WORKDIR /app
COPY --from=dependencies /app/ ./
COPY --from=build /app/apps/backend-core/dist ./apps/backend-core/dist
# Numeric, so Kubernetes can verify that it is not root.
USER 1000:1000
CMD ["node", "apps/backend-core/dist/main.js"]

FROM runtime AS worker
ENV APP_ROLE=worker PORT=3001
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=6s --start-period=30s CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# Last, so it is the default target. Compose also runs migrations and its worker from this image.
FROM runtime AS api
ENV APP_ROLE=api PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=6s --start-period=30s CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
