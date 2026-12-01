import type { Metadata } from "next";
import "./styles.css";

export const metadata: Metadata = {
  title: "ImageShare",
  description: "Send images directly from your iPhone to your browser.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
