import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));
const proxy = { "/api": "http://127.0.0.1:3000" };

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, root, "VITE_");
  const configured = env.VITE_API_BASE_URL?.trim();
  const deploy = command === "build" && (mode === "vercel" || process.env.VERCEL === "1");
  let origin = "";
  if (configured) {
    let url: URL;
    try {
      url = new URL(configured);
    } catch {
      throw new Error("VITE_API_BASE_URL must be an absolute API origin.");
    }
    const hostname = url.hostname.replace(/\.$/, "");
    const loopback = hostname === "localhost" || hostname.endsWith(".localhost") || /^127(?:\.\d{1,3}){3}$/.test(hostname)
      || hostname === "[::1]" || hostname.startsWith("[::ffff:7f");
    const validScheme = url.protocol === "https:" || (!deploy && loopback && url.protocol === "http:");
    const localOnly = loopback || hostname === "0.0.0.0" || hostname === "[::]";
    if (!validScheme || deploy && localOnly || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) {
      throw new Error("VITE_API_BASE_URL must be an HTTPS origin without credentials, path, query or fragment.");
    }
    origin = url.origin;
  } else if (deploy) {
    throw new Error("Set VITE_API_BASE_URL to the public HTTPS API origin before building on Vercel.");
  }

  return {
    plugins: [react(), {
      name: "restrict-api-origin",
      apply: "build",
      // Browsers enforce this together with the response header, so the page can only call this API.
      transformIndexHtml: () => origin ? [{
        tag: "meta", injectTo: "head-prepend" as const, attrs: { "http-equiv": "Content-Security-Policy", content: `connect-src ${origin}` },
      }] : [],
    }],
    define: { "import.meta.env.VITE_API_BASE_URL": JSON.stringify(origin) },
    server: { host: "127.0.0.1", proxy },
    preview: { proxy },
  };
});

