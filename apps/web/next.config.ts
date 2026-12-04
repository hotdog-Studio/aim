import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  // The monorepo root, so standalone tracing picks up @aim/core and the hoisted native modules.
  outputFileTracingRoot: fileURLToPath(new URL('../..', import.meta.url)),
  serverExternalPackages: ['better-sqlite3', '@node-rs/argon2'],
  transpilePackages: ['@aim/core'],
  // The server writes nothing into its own folder while it runs (design 6.10, Task 221): the installed app's folder may be read-only (a system-wide install, or a
  // folder the user cannot write to) and a run from a read-only folder must serve every page. Left on, Next's response cache wrote `.next/server/route-cache` (the
  // pages and routes it renders at the first request, such as the 404 page and `icon.svg`); off, the same cache lives in memory only, and
  // what the build already prerendered is read from where it was put. The Docker image and a native run behave the same.
  experimental: { isrFlushToDisk: false },
  // No AIM page uses `next/image`. Left on, Next's image optimiser answers `/_next/image` without a sign-in (the proxy does not run for `/_next/`)
  // and is the only code in the web that can load `sharp` (it could only do so with the login off); off, the route answers 404 before it validates
  // anything or loads `sharp`. Next's file trace still copies `sharp` into the standalone output (the optimiser is a static require of its server),
  // so the copy stays, but nothing loads it.
  images: { unoptimized: true },
  // No page, answer or asset may be framed, in every mode (D9, C5-07).
  headers: () => [
    {
      source: '/:path*',
      headers: [
        { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
        { key: 'X-Frame-Options', value: 'DENY' },
      ],
    },
  ],
};

export default nextConfig;
