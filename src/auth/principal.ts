import type { Authenticator } from "../types.ts";

const ENV_VAR = "PI_SERVER_AGENT_API_KEYS";

/** Parses `principalId:key` pairs (comma-separated). A bare key with no ":" is its own id. */
function parseStaticKeys(raw: string): Map<string, string> {
  const keys = new Map<string, string>();
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separatorIndex = trimmed.indexOf(":");
    const [principalId, key] = separatorIndex === -1 ? [trimmed, trimmed] : [trimmed.slice(0, separatorIndex), trimmed.slice(separatorIndex + 1)];
    keys.set(key, principalId);
  }
  return keys;
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1] ? match[1].trim() : null;
}

/**
 * Default Principal resolver (issue #3's open decision): a static key list read from
 * `PI_SERVER_AGENT_API_KEYS` — comma-separated `principalId:key` pairs, resolved from the
 * standard `Authorization: Bearer` header every OpenAI client already sends. This is the first
 * seam a production consumer touches; pass a custom `authenticate` to `createServer` (matching
 * the `Authenticator` shape) to resolve Principals from anything else — a database, an upstream
 * auth service, JWTs.
 */
export function staticKeyAuthenticator(raw: string | undefined = Bun.env[ENV_VAR]): Authenticator {
  const keys = parseStaticKeys(raw ?? "");
  return (req) => {
    const token = bearerToken(req);
    if (!token) return null;
    const principalId = keys.get(token);
    return principalId ? { id: principalId } : null;
  };
}
