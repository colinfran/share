import { cn } from "@/lib/utils";

/** A full-height page with its content centered, for sign-in and status screens. */
export function CenteredPage({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <main
      className={cn(
        "flex min-h-svh flex-col items-center justify-center gap-6 px-4 py-10",
        className,
      )}
    >
      {children}
    </main>
  );
}
