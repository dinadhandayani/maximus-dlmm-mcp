/** Constant-ish bearer check: true only when the header is `Bearer <token>` and
 *  matches the configured non-empty token. */
export function checkBearer(authHeader: string | undefined, token: string): boolean {
  if (!token) return false;
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length);
  return provided.length > 0 && provided === token;
}
