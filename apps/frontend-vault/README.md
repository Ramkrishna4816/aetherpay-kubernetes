# AetherPay frontend

The Vite dashboard uses the AetherPay REST API. Dashboard sign-in and API keys are issued by the backend. The frontend only needs the public API origin.

## Local development

Run `npm ci` at the repository root and start the API as described in the root README. Then run `npm run dev:frontend` and open the address Vite prints. The development server forwards `/api` to the API on port 3000 when `VITE_API_BASE_URL` is unset.

To serve a local production build with the same API proxy, run:

```sh
npm run build --workspace=frontend-vault
npm run preview --workspace=frontend-vault -- --host 127.0.0.1
```

Allow the preview origin in the local API CORS configuration and set `FRONTEND_URL` to the preview URL when running the browser smoke test against it.

## Vercel setup after local acceptance

| Setting | Value |
| --- | --- |
| Framework preset | Vite |
| Root Directory | `apps/frontend-vault` |
| Include source files outside Root Directory | Enabled |
| Node.js version | 22.x |
| Install Command | `cd ../.. && npm ci --workspace=frontend-vault --include-workspace-root=false` |
| Build Command | `npm run build -- --mode vercel` |
| Output Directory | `dist` |
| Production Deployment Protection | Off for a publicly reachable sign-in page |
| `VITE_API_BASE_URL` | Production HTTPS API origin, for example `https://api.example.com` |

Use the same variable in the Preview environment only when a reachable HTTPS API is available for preview. For preview sign-in, add the exact approved preview origins to the corresponding API CORS allowlist. Keep the Vercel option to skip unaffected monorepo projects enabled. The repository lockfile supplies the frontend-only install, and the build compiles only the frontend workspace. [Vercel monorepos](https://vercel.com/docs/monorepos) · [Vite on Vercel](https://vercel.com/docs/frameworks/frontend/vite)

The checked-in [Vercel configuration](vercel.json) supplies the commands, SPA fallback, and response headers. Vite validates the API origin at build time. Do not add database URLs, dashboard credentials, webhook signing secrets, or API key values as Vercel variables prefixed with `VITE_`.
