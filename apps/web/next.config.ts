import type { NextConfig } from "next";

const apiBackend = process.env.API_BACKEND_URL || process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:4000";

const nextConfig: NextConfig = {
  transpilePackages: ["@mirro/shared"],
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${apiBackend}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
