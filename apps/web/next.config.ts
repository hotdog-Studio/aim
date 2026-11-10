import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  // The monorepo root, so standalone tracing picks up @aim/core and the hoisted native modules.
  outputFileTracingRoot: fileURLToPath(new URL('../..', import.meta.url)),
  serverExternalPackages: ['better-sqlite3', '@node-rs/argon2'],
  transpilePackages: ['@aim/core'],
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
