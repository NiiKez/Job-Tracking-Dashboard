import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  // No "X-Powered-By: Next.js" header on responses.
  poweredByHeader: false,
  // `next dev` would otherwise write an AGENTS.md into the repo whenever an AI agent runs it.
  agentRules: false,
  // Dev only: keep the Next.js indicator off the sidebar's "Sync now" button.
  devIndicators: { position: "bottom-right" },
  partialPrefetching: true,
  // The app uses no next/image. This turns off /_next/image, which needs no sign-in and logs an
  // error with the address it was given: anyone could put text into the log and its alerts.
  images: { unoptimized: true },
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
