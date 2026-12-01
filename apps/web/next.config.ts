import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@imageshare/auth", "@imageshare/protocol"],
};

export default nextConfig;
