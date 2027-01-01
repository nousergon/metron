import { randomBytes } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server.js';
import { gate } from './src/web/gate.ts';

export async function proxy(request: NextRequest) {
  const nonce = randomBytes(16).toString('base64');
  const policy = `default-src 'self'; script-src 'nonce-${nonce}'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`;
  const headers = new Headers(request.headers);
  headers.set('Content-Security-Policy', policy);
  const refusal = await gate(request.headers.get('cookie'), process.env);
  const response = refusal ?? NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

// Every address that can answer with a page, also one that is not found.
export const config = { matcher: ['/((?!_next/static/).*)', '/'] };
