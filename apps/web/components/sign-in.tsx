"use client";

import { useEffect, useState } from "react";
import { REGEXP_ONLY_DIGITS } from "input-otp";
import {
  ArrowLeftIcon,
  KeyRoundIcon,
  LockKeyholeIcon,
  MailCheckIcon,
  MailIcon,
  MonitorSmartphoneIcon,
  ServerOffIcon,
} from "lucide-react";
import { AppLogo } from "@/components/app-logo";
import { CenteredPage } from "@/components/centered-page";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { Spinner } from "@/components/ui/spinner";
import { authClient } from "@/lib/auth-client";
import { isStandalone } from "@/lib/device";

type Step = "email" | "link-sent" | "code";

const CODE_LENGTH = 6;

/**
 * Remembers that a code was emailed, so the code step survives iOS reloading
 * the home-screen app while the person is in Mail. Kept as long as the code is
 * valid (5 minutes, set by the server).
 */
const PENDING_CODE_KEY = "share:pending-code";
const PENDING_CODE_MS = 5 * 60 * 1000;

function savePendingCode(email: string) {
  try {
    localStorage.setItem(PENDING_CODE_KEY, JSON.stringify({ email, sentAt: Date.now() }));
  } catch {
    // Storage can be unavailable; the code step then just won't survive a reload.
  }
}

function clearPendingCode() {
  try {
    localStorage.removeItem(PENDING_CODE_KEY);
  } catch {}
}

function loadPendingCode(): string | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(PENDING_CODE_KEY) ?? "null") as {
      email?: unknown;
      sentAt?: unknown;
    } | null;
    if (
      typeof saved?.email === "string" &&
      typeof saved.sentAt === "number" &&
      Date.now() - saved.sentAt < PENDING_CODE_MS
    ) {
      return saved.email;
    }
  } catch {}
  clearPendingCode();
  return undefined;
}

/**
 * Browser tabs sign in with an emailed link. The home-screen app uses an
 * emailed code instead: on iPhone a link opens in Safari, which does not share
 * the app's sign-in.
 */
export function SignIn() {
  const [standalone, setStandalone] = useState(false);
  const [preferCode, setPreferCode] = useState(false);
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [resent, setResent] = useState(false);

  const codeMode = standalone || preferCode;

  useEffect(() => {
    setStandalone(isStandalone());
    const pendingEmail = loadPendingCode();
    if (pendingEmail) {
      setEmail(pendingEmail);
      setPreferCode(true);
      setStep("code");
    }
  }, []);

  const startOver = (useCode = preferCode) => {
    clearPendingCode();
    setPreferCode(useCode);
    setStep("email");
    setCode("");
    setError("");
    setResent(false);
  };

  const sendEmail = async () => {
    setError("");
    setSubmitting(true);
    try {
      if (codeMode) {
        const result = await authClient.emailOtp.sendVerificationOtp({
          email,
          type: "sign-in",
        });
        if (result.error) {
          setError(result.error.message ?? "Could not send a sign-in code.");
          return;
        }
        savePendingCode(email);
        setResent(step === "code");
        setCode("");
        setStep("code");
      } else {
        const result = await authClient.signIn.magicLink({ email, callbackURL: "/" });
        if (result.error) {
          setError(result.error.message ?? "Could not send a sign-in link.");
          return;
        }
        setStep("link-sent");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const verifyCode = async (otp: string) => {
    if (submitting) return;
    setError("");
    setResent(false);
    setSubmitting(true);
    try {
      const result = await authClient.signIn.emailOtp({ email, otp });
      if (result.error) {
        setError(result.error.message ?? "That code didn't work. Check it and try again.");
        setCode("");
      } else {
        clearPendingCode();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <CenteredPage>
      <div className="flex flex-col items-center gap-4 text-center">
        <AppLogo className="size-16" />
        <div className="space-y-1.5">
          <h1 className="text-2xl font-semibold tracking-tight">Share</h1>
          <p className="max-w-xs text-balance text-muted-foreground">
            Send photos straight from one of your devices to another.
          </p>
        </div>
      </div>

      <Card className="w-full max-w-sm shadow-sm">
        {step === "link-sent" ? (
          <>
            <CardHeader className="justify-items-center text-center">
              <StepIcon>
                <MailCheckIcon />
              </StepIcon>
              <CardTitle className="text-lg">Check your email</CardTitle>
              <CardDescription className="text-balance">
                We sent a sign-in link to{" "}
                <span className="font-medium wrap-anywhere text-foreground">{email}</span>. Open
                it in this browser to finish signing in.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button
                className="h-10 w-full"
                onClick={() => startOver()}
                size="lg"
                type="button"
                variant="outline"
              >
                <ArrowLeftIcon />
                Use a different email
              </Button>
            </CardContent>
            <CardFooter className="justify-center">
              <Button onClick={() => startOver(true)} size="sm" type="button" variant="link">
                Sign in with a code instead
              </Button>
            </CardFooter>
          </>
        ) : step === "code" ? (
          <>
            <CardHeader className="justify-items-center text-center">
              <StepIcon>
                <KeyRoundIcon />
              </StepIcon>
              <CardTitle className="text-lg">Enter your code</CardTitle>
              <CardDescription className="text-balance">
                We emailed a {CODE_LENGTH}-digit code to{" "}
                <span className="font-medium wrap-anywhere text-foreground">{email}</span>. It
                expires in 5 minutes.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void verifyCode(code);
                }}
              >
                <FieldGroup>
                  <Field className="items-center" data-invalid={Boolean(error)}>
                    <FieldLabel className="sr-only" htmlFor="code">
                      Sign-in code
                    </FieldLabel>
                    <InputOTP
                      autoComplete="one-time-code"
                      autoFocus
                      containerClassName="justify-center"
                      disabled={submitting}
                      id="code"
                      inputMode="numeric"
                      maxLength={CODE_LENGTH}
                      onChange={setCode}
                      onComplete={(value: string) => void verifyCode(value)}
                      pattern={REGEXP_ONLY_DIGITS}
                      value={code}
                    >
                      <InputOTPGroup>
                        {Array.from({ length: CODE_LENGTH }, (_, index) => (
                          <InputOTPSlot
                            aria-invalid={Boolean(error)}
                            className="size-10 text-lg sm:size-11"
                            index={index}
                            key={index}
                          />
                        ))}
                      </InputOTPGroup>
                    </InputOTP>
                    {error ? (
                      <FieldError className="text-center">{error}</FieldError>
                    ) : (
                      resent && (
                        <FieldDescription className="text-center">
                          We sent a new code.
                        </FieldDescription>
                      )
                    )}
                  </Field>
                  <Button
                    className="h-10"
                    disabled={submitting || code.length !== CODE_LENGTH}
                    size="lg"
                    type="submit"
                  >
                    {submitting && <Spinner />}
                    Sign in
                  </Button>
                </FieldGroup>
              </form>
            </CardContent>
            <CardFooter className="justify-between gap-2">
              <Button onClick={() => startOver()} size="sm" type="button" variant="ghost">
                <ArrowLeftIcon />
                Different email
              </Button>
              <Button
                disabled={submitting}
                onClick={() => void sendEmail()}
                size="sm"
                type="button"
                variant="ghost"
              >
                Resend code
              </Button>
            </CardFooter>
          </>
        ) : (
          <>
            <CardHeader>
              <CardTitle className="text-lg">Sign in</CardTitle>
              <CardDescription>
                Sign in on each device you want to share between, such as your phone and
                your computer.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void sendEmail();
                }}
              >
                <FieldGroup>
                  <Field data-invalid={Boolean(error)}>
                    <FieldLabel htmlFor="email">Email address</FieldLabel>
                    <Input
                      aria-invalid={Boolean(error)}
                      autoComplete="email"
                      className="h-10"
                      id="email"
                      onChange={(event) => setEmail(event.target.value)}
                      placeholder="you@example.com"
                      required
                      type="email"
                      value={email}
                    />
                    {error && <FieldError>{error}</FieldError>}
                  </Field>
                  <Button className="h-10" disabled={submitting} size="lg" type="submit">
                    {submitting ? <Spinner /> : <MailIcon />}
                    {codeMode ? "Email me a sign-in code" : "Email me a sign-in link"}
                  </Button>
                </FieldGroup>
              </form>
            </CardContent>
            {!standalone && (
              <CardFooter className="justify-center">
                <Button
                  onClick={() => startOver(!preferCode)}
                  size="sm"
                  type="button"
                  variant="link"
                >
                  {preferCode
                    ? "Sign in with an email link instead"
                    : "Sign in with a code instead"}
                </Button>
              </CardFooter>
            )}
          </>
        )}
      </Card>

      <ul className="grid w-full max-w-sm grid-cols-3 gap-3 text-center text-xs text-muted-foreground">
        <Feature icon={<LockKeyholeIcon />} text="Encrypted device to device" />
        <Feature icon={<ServerOffIcon />} text="Never stored on a server" />
        <Feature icon={<MonitorSmartphoneIcon />} text="Phone, tablet, or computer" />
      </ul>
    </CenteredPage>
  );
}

function StepIcon({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-2 flex size-12 items-center justify-center rounded-full bg-primary/10 text-primary [&_svg]:size-6">
      {children}
    </div>
  );
}

function Feature({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <li className="flex flex-col items-center gap-2 text-balance [&_svg]:size-4 [&_svg]:text-primary">
      {icon}
      {text}
    </li>
  );
}
