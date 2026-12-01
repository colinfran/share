import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { betterAuth } from "better-auth";
import { magicLink } from "better-auth/plugins";
import { MongoClient } from "mongodb";

let authInstance: ReturnType<typeof createAuth> | undefined;

async function deliverMagicLink(
  email: string,
  url: string,
  metadata?: Record<string, unknown>,
) {
  const appOrigin = process.env.APP_ORIGIN;
  const emailApiKey = process.env.USESEND_API_KEY;
  const emailBaseUrl = process.env.USESEND_BASE_URL;
  const emailFrom = process.env.AUTH_EMAIL_FROM;
  const allowedEmails = (process.env.AUTH_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((address) => address.trim().toLowerCase())
    .filter(Boolean);
  if (!appOrigin || !emailApiKey || !emailBaseUrl || !emailFrom || allowedEmails.length === 0) {
    throw new Error("App origin, email settings, and AUTH_ALLOWED_EMAILS are required.");
  }
  if (!allowedEmails.includes(email.trim().toLowerCase())) {
    throw new Error("This email address is not allowed to sign in.");
  }

  const iosLink =
    metadata?.client === "ios"
      ? new URL(`/native-auth?token=${encodeURIComponent(new URL(url).searchParams.get("token") ?? "")}`, appOrigin).toString()
      : url;

  const response = await fetch(new URL("/v1/emails", emailBaseUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${emailApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: emailFrom,
      to: email,
      subject: "Your ImageShare sign-in link",
      text: `Sign in to ImageShare: ${iosLink}\n\nThis link expires shortly and can only be used once.`,
      html: `<p>Use this link to sign in to ImageShare:</p><p><a href="${escapeHtml(iosLink)}">Sign in</a></p><p>This link expires shortly and can only be used once.</p>`,
    }),
  });

  if (!response.ok) {
    throw new Error(`Magic-link email delivery failed with HTTP ${response.status}.`);
  }
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character]!;
  });
}

function createAuth() {
  const appOrigin = process.env.APP_ORIGIN;
  const databaseUri = process.env.MONGODB_URI;
  const databaseName = process.env.MONGODB_DB;
  const authSecret = process.env.BETTER_AUTH_SECRET;
  if (!appOrigin || !databaseUri || !databaseName || !authSecret) {
    throw new Error("APP_ORIGIN, MongoDB, and Better Auth settings are required.");
  }

  const client = new MongoClient(databaseUri);
  const database = client.db(databaseName);
  return betterAuth({
    appName: "ImageShare",
    baseURL: appOrigin,
    secret: authSecret,
    database: mongodbAdapter(database, { client }),
    trustedOrigins: [appOrigin],
    plugins: [
      magicLink({
        expiresIn: 300,
        sendMagicLink: async ({ email, url, metadata }) => {
          await deliverMagicLink(email, url, metadata);
        },
      }),
    ],
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
    },
  });
}

export function getAuth() {
  authInstance ??= createAuth();
  return authInstance;
}
