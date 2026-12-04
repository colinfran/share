import Image from "next/image";
import { cn } from "@/lib/utils";

/** The app icon, the same one used on the home screen. */
export function AppLogo({ className }: { className?: string }) {
  return (
    <Image
      alt=""
      className={cn("size-8 shrink-0 rounded-[22%] shadow-sm", className)}
      height={192}
      loading="eager"
      src="/icon-192.png"
      width={192}
    />
  );
}
