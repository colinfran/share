"use client";

import { createAuthClient } from "better-auth/react";
import { emailOTPClient, magicLinkClient } from "better-auth/client/plugins";

export const authClient = createAuthClient({
  baseURL: typeof window === "undefined" ? process.env.APP_ORIGIN : window.location.origin,
  plugins: [magicLinkClient(), emailOTPClient()],
});
