import { visitor } from './session.ts';

type Settings = Readonly<Record<string, string | undefined>>;

function refuse(status: number, text: string) {
  return new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

/** The answer for everyone but the owner of a stored portfolio, or null to let the request through. */
export async function gate(cookie: string | null, settings: Settings): Promise<Response | null> {
  // Set but empty is a mistake in the settings, and must not open the door.
  if (settings.METRON_DATABASE_URL === undefined) return null;
  const { METRON_AUTH_URL: authUrl, METRON_OWNER_ID: owner, METRON_SIGN_IN_URL: signIn } = settings;
  const who = authUrl && owner && signIn ? await visitor(cookie, { authUrl, owner }) : 'unavailable';
  switch (who) {
    case 'owner':
      return null;
    case 'nobody':
      return new Response(null, { status: 303, headers: { Location: signIn ?? '' } });
    case 'other':
      return refuse(403, 'This page is not for you.');
    case 'unavailable':
      return refuse(503, 'Sign-in is not available.');
  }
}
