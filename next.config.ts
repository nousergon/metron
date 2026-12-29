import type { NextConfig } from 'next';

process.env.NEXT_TELEMETRY_DISABLED = '1';

export default function config(): NextConfig {
  const basePath = process.env.METRON_BASE_PATH;
  if (basePath !== undefined && (!basePath.startsWith('/') || basePath.endsWith('/'))) {
    throw new Error('METRON_BASE_PATH must start with / and must not end with /.');
  }
  return { output: 'standalone', images: { unoptimized: true }, poweredByHeader: false, basePath: basePath ?? '' };
}
