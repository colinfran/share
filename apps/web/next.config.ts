import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@share/auth", "@share/protocol"],
};

export default nextConfig;
