import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { betterAuth } from "better-auth";
import { emailOTP, magicLink } from "better-auth/plugins";
import { MongoClient } from "mongodb";

let authInstance: ReturnType<typeof createAuth> | undefined;

/** Sign-in links and codes both expire after five minutes. */
const SIGN_IN_TTL_SECONDS = 300;

type Email = { to: string; subject: string; text: string; html: string };

function isAllowedEmail(address: string) {
  return (process.env.AUTH_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((allowed) => allowed.trim().toLowerCase())
    .filter(Boolean)
    .includes(address.trim().toLowerCase());
}

/** Sends a sign-in email, but only to addresses in AUTH_ALLOWED_EMAILS. */
async function deliverSignInEmail(email: Email) {
  const emailApiKey = process.env.USESEND_API_KEY;
  const emailBaseUrl = process.env.USESEND_BASE_URL;
  const emailFrom = process.env.AUTH_EMAIL_FROM;
  if (!emailApiKey || !emailBaseUrl || !emailFrom || !process.env.AUTH_ALLOWED_EMAILS) {
    throw new Error("Email settings and AUTH_ALLOWED_EMAILS are required.");
  }
  if (!isAllowedEmail(email.to)) {
    throw new Error("This email address is not allowed to sign in.");
  }

  // Franceschini Email (useSend) serves its public API under /api.
  const response = await fetch(new URL("/api/v1/emails", emailBaseUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${emailApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: emailFrom, ...email }),
  });

  if (!response.ok) {
    throw new Error(`Sign-in email delivery failed with HTTP ${response.status}.`);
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
  // Filled in once the instance below exists, before any sign-in can happen.
  let users: { findUserById(id: string): Promise<{ email: string } | null> } | undefined;
  const auth = betterAuth({
    appName: "ImageShare",
    baseURL: appOrigin,
    secret: authSecret,
    database: mongodbAdapter(database, { client }),
    trustedOrigins: [appOrigin],
    plugins: [
      // In a browser tab: an emailed link that signs that browser in.
      magicLink({
        expiresIn: SIGN_IN_TTL_SECONDS,
        sendMagicLink: async ({ email, url }) => {
          await deliverSignInEmail({
            to: email,
            subject: "Your ImageShare sign-in link",
            text: `Sign in to ImageShare: ${url}\n\nThis link expires in 5 minutes and can only be used once.`,
            html: `<p>Use this link to sign in to ImageShare:</p><p><a href="${escapeHtml(url)}">Sign in</a></p><p>This link expires in 5 minutes and can only be used once.</p>`,
          });
        },
      }),
      // In the home-screen app: a code typed into the app. An emailed link would
      // open in the phone's browser, which does not share the app's sign-in.
      emailOTP({
        expiresIn: SIGN_IN_TTL_SECONDS,
        allowedAttempts: 3,
        storeOTP: "hashed",
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (type !== "sign-in") {
            throw new Error("Only sign-in codes are supported.");
          }
          await deliverSignInEmail({
            to: email,
            subject: `${otp} is your ImageShare sign-in code`,
            text: `Your ImageShare sign-in code is ${otp}\n\nEnter it in the ImageShare app. It expires in 5 minutes and can only be used once.`,
            html: `<p>Your ImageShare sign-in code is:</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${escapeHtml(otp)}</p><p>Enter it in the ImageShare app. It expires in 5 minutes and can only be used once.</p>`,
          });
        },
      }),
    ],
    // The allowlist is enforced here too, not only when emailing: a sign-in code
    // is stored for any address that asks, and a short code can be guessed.
    databaseHooks: {
      user: {
        create: {
          before: async (user) => isAllowedEmail(user.email),
        },
      },
      session: {
        create: {
          before: async (session) => {
            const user = await users?.findUserById(session.userId);
            return Boolean(user && isAllowedEmail(user.email));
          },
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
    },
  });
  void auth.$context.then((context) => {
    users = context.internalAdapter;
  });
  return auth;
}

export function getAuth() {
  authInstance ??= createAuth();
  return authInstance;
}
