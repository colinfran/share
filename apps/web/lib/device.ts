/** Running from the home screen rather than in a browser tab. */
export function isStandalone() {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function deviceLabel() {
  const ua = navigator.userAgent;
  const browser = /Edg(A|iOS)?\//.test(ua)
    ? "Edge"
    : /Firefox\/|FxiOS\//.test(ua)
      ? "Firefox"
      : /Chrome\/|CriOS\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Macintosh|Mac OS X/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /CrOS/.test(ua)
              ? "ChromeOS"
              : /Linux/.test(ua)
                ? "Linux"
                : "this device";
  return isStandalone() ? `Share app on ${os}` : `${browser} on ${os}`;
}

/** The kind of hardware a label from deviceLabel() describes, for picking an icon. */
export function deviceKind(label: string): "phone" | "tablet" | "computer" {
  if (/\b(iPhone|Android)$/.test(label)) return "phone";
  if (/\biPad$/.test(label)) return "tablet";
  return "computer";
}
