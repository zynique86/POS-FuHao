import type { NextConfig } from "next";

// A stamp for this build. It is baked into both the browser bundle and the
// /api/version route, so an old tab can ask the server "is there a newer
// build?" and compare. Changes on every Vercel deployment.
const BUILD_ID =
  process.env.VERCEL_DEPLOYMENT_ID ||
  process.env.VERCEL_GIT_COMMIT_SHA ||
  "dev";

const nextConfig: NextConfig = {
  env: { NEXT_PUBLIC_BUILD_ID: BUILD_ID },
};

export default nextConfig;
