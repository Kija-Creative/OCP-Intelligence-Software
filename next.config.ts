import { existsSync } from "node:fs";
import { join } from "node:path";
import type { NextConfig } from "next";

// The studio's logo: drop the file at public/brand/ocp-logo.svg (or .png / .webp) and rebuild. It is detected at BUILD time
// (public/ is not part of the serverless function bundle, so it cannot be probed at runtime) and becomes the default logo.
const DEFAULT_LOGO = ["svg", "png", "webp"].map((e) => `/brand/ocp-logo.${e}`).find((p) => existsSync(join(process.cwd(), "public", p))) ?? "";

const nextConfig: NextConfig = {
  env: { NEXT_PUBLIC_DEFAULT_LOGO: DEFAULT_LOGO },
  // The embedded demo database applies these SQL files at runtime.
  outputFileTracingIncludes: { "/**": ["./supabase/**/*"] },
  // PGlite ships WASM + data files that must not be bundled.
  serverExternalPackages: ["@electric-sql/pglite", "pg"],
  // Baseline security headers for every response. (A strict nonce-based CSP is a documented follow-up: see SECURITY.md.)
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
        { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
      ],
    }];
  },
  poweredByHeader: false,
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
