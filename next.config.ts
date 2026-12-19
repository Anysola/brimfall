import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  serverExternalPackages: ["@aws-sdk/client-s3", "@aws-sdk/s3-request-presigner"],
  async headers() {
    const common = [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
    ];
    return [
      {
        // Everything except signed Bunny files, which the preview dialog embeds same-origin.
        source: "/((?!api/bunny/object$).*)",
        headers: [{ key: "X-Frame-Options", value: "DENY" }, ...common],
      },
      {
        source: "/api/bunny/object",
        headers: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }, ...common],
      },
    ];
  },
};

export default nextConfig;
