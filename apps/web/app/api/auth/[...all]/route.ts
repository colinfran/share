import { getAuth } from "@imageshare/auth";
import { toNextJsHandler } from "better-auth/next-js";

export const runtime = "nodejs";

async function handle(request: Request) {
  const handlers = toNextJsHandler(getAuth());
  return request.method === "GET" ? handlers.GET(request) : handlers.POST(request);
}

export const GET = handle;
export const POST = handle;
