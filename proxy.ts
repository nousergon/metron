import { randomBytes } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server.js';
import { keepName } from './src/parts/table-address.ts';
import { gate } from './src/web/gate.ts';
import { chosen } from './src/web/view.ts';

export async function proxy(request: NextRequest) {
  const nonce = randomBytes(16).toString('base64');
  const policy = `default-src 'self'; script-src 'nonce-${nonce}'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`;
  const headers = new Headers(request.headers);
  headers.set('Content-Security-Policy', policy);
  const refusal = await gate(request.headers.get('cookie'), process.env);
  const response = refusal ?? remember(request) ?? NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

// A page can't write a cookie. The address that stays has no mark, so a reload or an old tab chooses nothing.
function remember({ nextUrl }: NextRequest) {
  const choice = chosen(nextUrl);
  if (!choice) return null;
  const address = nextUrl.clone();
  address.searchParams.delete(keepName);
  const response = NextResponse.redirect(address);
  const path = nextUrl.basePath || '/';
  response.cookies.set({ ...choice, path, maxAge: 365 * 86_400, httpOnly: true, sameSite: 'lax' });
  return response;
}

// Every address that can answer with a page, also one that is not found.
export const config = { matcher: ['/((?!_next/static/).*)', '/'] };
