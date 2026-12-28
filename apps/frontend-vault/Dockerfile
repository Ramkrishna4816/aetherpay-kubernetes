FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/backend-core/package.json apps/backend-core/
COPY apps/frontend-vault/package.json apps/frontend-vault/
RUN npm ci --workspace=frontend-vault --include-workspace-root=false
COPY apps/frontend-vault apps/frontend-vault
# No API address is built in. The page calls /api on its own host, so one image works everywhere.
RUN npm run build --workspace=frontend-vault

FROM nginx:stable-alpine-slim
# The base image can lag behind Alpine's security fixes.
RUN apk upgrade --no-cache
COPY apps/frontend-vault/nginx.conf /etc/nginx/nginx.conf
COPY --from=build /app/apps/frontend-vault/dist /usr/share/nginx/html
USER 101:101
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/healthz"]
ENTRYPOINT ["nginx"]
CMD ["-g", "daemon off;"]
