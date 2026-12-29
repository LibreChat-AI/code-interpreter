import { json } from 'express';
import type { RequestHandler } from 'express';

/**
 * Sign-in runs before the JSON body is read, so a caller without a valid
 * credential is refused on its headers alone. Where no sign-in is configured
 * and the user may be named in the body, the body has to come first.
 */
export function signedInBody(
  auth: RequestHandler,
  limit: string | number,
  userFromBody = false,
): RequestHandler[] {
  const body = json({ limit });
  return userFromBody ? [body, auth] : [auth, body];
}
