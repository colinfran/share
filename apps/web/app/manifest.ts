import type { MetadataRoute } from "next";

/** Makes Share installable with "Add to Home Screen". */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "Share",
    short_name: "Share",
    description: "Send files and text directly between your own devices.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#f4f8f6",
    theme_color: "#f4f8f6",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      {
        src: "/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
