import type { NextConfig } from 'next';

process.env.NEXT_TELEMETRY_DISABLED = '1';

export default {
  poweredByHeader: false,
  basePath: process.env.METRON_BASE_PATH ?? '',
  output: 'standalone',
  // No page uses Next's image optimizer. Keep its native libraries out of the wheel.
  images: { unoptimized: true },
  outputFileTracingExcludes: { '*': ['**/node_modules/sharp/**', '**/node_modules/@img/**'] },
} satisfies NextConfig;
