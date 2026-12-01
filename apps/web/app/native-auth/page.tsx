"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";

function NativeAuthFallback() {
  const search = useSearchParams();
  const token = search.get("token");
  const callbackURL = encodeURIComponent("/");
  const verifyURL = token
    ? `/api/auth/magic-link/verify?token=${encodeURIComponent(token)}&callbackURL=${callbackURL}`
    : undefined;

  return (
    <main className="shell">
      <section className="card narrow">
        <p className="eyebrow">ImageShare</p>
        <h1>Continue signing in</h1>
        <p>
          If the ImageShare iPhone app did not open, continue in this browser.
          This link can be used once.
        </p>
        {verifyURL ? (
          <a className="button" href={verifyURL}>
            Continue in browser
          </a>
        ) : (
          <p role="alert">This sign-in link is missing its verification token.</p>
        )}
      </section>
    </main>
  );
}

export default function NativeAuthPage() {
  return (
    <Suspense fallback={<main className="shell">Loading sign-in…</main>}>
      <NativeAuthFallback />
    </Suspense>
  );
}
