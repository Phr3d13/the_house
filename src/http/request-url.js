/**
 * Parse an HTTP request target using the standardized WHATWG URL API.
 * Duplicate query keys retain Node's familiar string-or-array behavior.
 */
export function parseRequestTarget(requestTarget) {
  const parsed = new URL(requestTarget, 'http://localhost');
  const query = Object.create(null);

  for (const [key, value] of parsed.searchParams) {
    if (!Object.hasOwn(query, key)) {
      query[key] = value;
    } else if (Array.isArray(query[key])) {
      query[key].push(value);
    } else {
      query[key] = [query[key], value];
    }
  }

  return { pathname: parsed.pathname, query };
}
