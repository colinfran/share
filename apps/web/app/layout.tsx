import type { Metadata, Viewport } from "next";
import "./styles.css";

export const metadata: Metadata = {
  title: "ImageShare",
  description: "Send images directly between your own devices.",
  applicationName: "ImageShare",
  // Lets iOS run the page full-screen when it is added to the home screen.
  appleWebApp: {
    capable: true,
    title: "ImageShare",
    statusBarStyle: "default",
  },
};

export const viewport: Viewport = {
  themeColor: "#f2f5f1",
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
