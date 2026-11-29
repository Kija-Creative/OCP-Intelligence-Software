import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The embedded demo database applies these SQL files at runtime.
  outputFileTracingIncludes: { "/**": ["./supabase/**/*"] },
  // PGlite ships WASM + data files that must not be bundled.
  serverExternalPackages: ["@electric-sql/pglite", "pg"],
  /* config options here */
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
