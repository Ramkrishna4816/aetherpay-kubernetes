// The Railway project, applied by a person with "railway config apply". See docs/RAILWAY.md.
// Three services, one volume: the most that Railway's Free plan allows.
import { defineRailway, image, postgres, project, service } from "railway/iac";

/** The exact Vercel address, with no trailing slash. The API refuses every other browser origin. */
export const frontendOrigin = "https://CHANGE-ME.vercel.app";

const letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

export default defineRailway(({ command }) => {
  if (command === "apply" && frontendOrigin.includes("CHANGE-ME")) throw new Error("Set frontendOrigin in .railway/railway.ts first.");

  // Railway attaches the volume. Railway generates the owner's password.
  const database = postgres("postgres");

  // An image service, because the Redis template would need a second volume. Everything here can be lost safely.
  // Free services sleep after 5 quiet minutes. The keep-alive packets are meant to prevent that between visits.
  const cache = service("redis", {
    source: image("redis:7"),
    start: `/bin/sh -c "exec docker-entrypoint.sh redis-server --save '' --appendonly no --tcp-keepalive 60 --maxmemory 64mb --maxmemory-policy noeviction --requirepass $REDIS_PASSWORD"`,
    env: { REDIS_PASSWORD: { generator: `\${{secret(48, "${letters}")}}` } },
  });

  // No source: "railway up" uploads the code, so Railway needs no access to GitHub.
  const api = service("api", {
    build: { builder: "DOCKERFILE", dockerfilePath: "apps/backend-core/Dockerfile" },
    replicas: 1,
    deploy: {
      // Creates the limited database role and migrates. A failure leaves the running version in place.
      preDeployCommand: ["node apps/backend-core/dist/infra/prepareDatabase.js"],
      preDeployTimeoutSeconds: 180,
      // The process listens only after PostgreSQL and Redis answered, so /live is enough to accept a release.
      // It needs no dependency later, so a database outage cannot turn into a restart loop.
      healthcheckPath: "/live",
      healthcheckTimeout: 120,
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 10,
      // Circuit breakers live in memory. The old process gets 25 seconds to finish its work.
      overlapSeconds: 0,
      drainingSeconds: 25,
    },
    env: {
      APP_ROLE: "all",
      PORT: "3000",
      CORS_ORIGIN: frontendOrigin,
      APP_DATABASE_PASSWORD: { generator: `\${{secret(48, "${letters}")}}` },
      DATABASE_URL: "postgresql://aether_app:${{APP_DATABASE_PASSWORD}}@${{postgres.PGHOST}}:${{postgres.PGPORT}}/${{postgres.PGDATABASE}}",
      MIGRATION_DATABASE_URL: "postgresql://${{postgres.PGUSER}}:${{postgres.PGPASSWORD}}@${{postgres.PGHOST}}:${{postgres.PGPORT}}/${{postgres.PGDATABASE}}",
      // family=0 accepts both address types that Railway's private network can return.
      REDIS_URL: "redis://:${{redis.REDIS_PASSWORD}}@${{redis.RAILWAY_PRIVATE_DOMAIN}}:6379?family=0",
      WEBHOOK_ENCRYPTION_KEY: { generator: '${{secret(64, "abcdef0123456789")}}', isSealed: true },
      PG_POOL_MAX: "8",
      POSTGRES_MAX_WAL_MB: "64",
      ENABLE_CHAOS_ADMIN: "false",
      DEMO_MODE: "true",
      DEMO_DAILY_LIMIT: "15",
      DEMO_MAX_DATABASE_MB: "300",
      // Railway's proxy replaces X-Real-IP. Its own address has been seen in this range but is not documented,
      // so confirm it after deployment. If it is wrong, visitors share one limit and the log says so.
      TRUSTED_PROXIES: "100.64.0.0/10",
      CLIENT_IP_HEADER: "x-real-ip",
    },
  });

  return project("aetherpay", { variables: { ignore: ["RAILWAY_*"] }, resources: [database, cache, api] });
});
