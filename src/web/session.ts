export type Visitor = 'owner' | 'other' | 'nobody' | 'unavailable';

/** Asks the sign-in service whose cookie this is. Only its clear answer says that nobody is signed in. */
export async function visitor(
  cookie: string | null | undefined,
  { authUrl, owner }: { authUrl: string; owner: string },
): Promise<Visitor> {
  if (!cookie) return 'nobody';
  try {
    const response = await fetch(`${authUrl}/api/auth/get-session`, {
      headers: { cookie },
      redirect: 'error',
      // Also ends an answer that began in time and then stops.
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return 'unavailable';
    const session = (await response.json()) as { user?: { id?: unknown } } | null;
    if (session === null) return 'nobody';
    const id = session.user?.id;
    if (typeof id !== 'string' || !id) return 'unavailable';
    return id === owner ? 'owner' : 'other';
  } catch {
    // The error is dropped, because it can hold the cookie or the answer.
    return 'unavailable';
  }
}
