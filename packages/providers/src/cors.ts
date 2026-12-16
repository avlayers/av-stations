/**
 * Parsed CORS origin allowlist supporting wildcard (`*`), exact origins
 * (`https://www.windy.com`), and port-wildcard origins (`http://localhost:*`,
 * `http://127.0.0.1:*`).
 */
export interface CorsPolicy {
  /** Whether the policy allows any origin (`*`). */
  readonly wildcard: boolean;
  /** Whether responses must include `Vary: Origin`. */
  readonly varyOrigin: boolean;
  /** Resolves the `Access-Control-Allow-Origin` header value for a request `Origin`, or `null` to omit it. */
  resolve(requestOrigin: string | null): string | null;
}

const PORT_WILDCARD_PATTERN = /^(https?:)\/\/([a-z0-9.-]+):\*$/i;

/**
 * Parses a `CORS_ORIGIN` value (`*`, a single origin, or a comma-separated
 * allowlist including `http://localhost:*` / `http://127.0.0.1:*` entries).
 */
export function parseCorsPolicy(spec: string | readonly string[] | undefined): CorsPolicy {
  const rawEntries = spec === undefined
    ? ['*']
    : (typeof spec === 'string' ? spec.split(',') : spec)
        .map(entry => entry.trim())
        .filter(entry => entry.length > 0);

  if (rawEntries.includes('*')) {
    return {
      wildcard: true,
      varyOrigin: false,
      resolve: () => '*',
    };
  }

  if (rawEntries.length === 0) {
    return {
      wildcard: false,
      varyOrigin: true,
      resolve: () => null,
    };
  }

  const exactOrigins = new Set<string>();
  const portWildcards: Array<{ readonly protocol: string; readonly hostname: string }> = [];

  for (const entry of rawEntries) {
    const wildcardMatch = PORT_WILDCARD_PATTERN.exec(entry);
    if (wildcardMatch) {
      portWildcards.push({
        protocol: wildcardMatch[1]!.toLowerCase(),
        hostname: wildcardMatch[2]!.toLowerCase(),
      });
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new RangeError(`Invalid CORS origin: ${entry}`);
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== entry) {
      throw new RangeError(`Invalid CORS origin: ${entry}`);
    }
    exactOrigins.add(parsed.origin);
  }

  const singleExactOrigin =
    exactOrigins.size === 1 && portWildcards.length === 0 ? [...exactOrigins][0]! : null;

  return {
    wildcard: false,
    varyOrigin: true,
    resolve(requestOrigin: string | null): string | null {
      if (requestOrigin === null || requestOrigin.trim() === '') {
        return singleExactOrigin;
      }
      let parsed: URL;
      try {
        parsed = new URL(requestOrigin);
      } catch {
        return null;
      }
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.origin !== requestOrigin
      ) {
        return null;
      }
      if (exactOrigins.has(parsed.origin)) {
        return parsed.origin;
      }
      for (const pattern of portWildcards) {
        if (parsed.protocol === pattern.protocol && parsed.hostname === pattern.hostname) {
          return parsed.origin;
        }
      }
      return null;
    },
  };
}

/** Appends a header name to `Vary` without duplicating existing tokens. */
export function appendVaryHeader(headers: Headers, token: string): void {
  const existing = headers.get('Vary');
  if (!existing) {
    headers.set('Vary', token);
    return;
  }
  const normalized = token.toLowerCase();
  const tokens = existing
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0);
  if (tokens.some(part => part.toLowerCase() === normalized)) {
    return;
  }
  headers.set('Vary', [...tokens, token].join(', '));
}

/** Applies `Access-Control-Allow-Origin` and `Vary: Origin` for the given request `Origin`. */
export function applyCorsHeaders(
  headers: Headers,
  policy: CorsPolicy,
  requestOrigin: string | null,
): void {
  const allowed = policy.resolve(requestOrigin);
  if (allowed !== null) {
    headers.set('Access-Control-Allow-Origin', allowed);
  } else {
    headers.delete('Access-Control-Allow-Origin');
  }
  if (policy.varyOrigin) {
    appendVaryHeader(headers, 'Origin');
  }
}
