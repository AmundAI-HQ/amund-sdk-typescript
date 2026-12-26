/**
 * Spot an answer that did not come from the Amund API (amund-agile#661).
 *
 * A sign-in page or proxy in front of the API answers a key with a redirect, or with an HTML page
 * and a 200. Neither means the data was saved. Requests pass `redirect: "manual"` so a redirect is
 * never followed to another host.
 */

/**
 * What came back when it was not the API, else undefined. Names only the redirect's host: a sign-in
 * URL carries tokens in its query.
 */
export function describeNonApiAnswer(
  status: number,
  contentType: string | null | undefined,
  location: string | null | undefined,
): string | undefined {
  let got: string;
  if (status >= 300 && status < 400 && status !== 304) {
    let host = "";
    try {
      host = ` to ${new URL(location ?? "").hostname}`;
    } catch {
      // Relative or missing: there is no other host to name.
    }
    got = `a redirect (HTTP ${status}${host})`;
  } else if (status >= 200 && status < 300 && /^text\/html/i.test(contentType ?? "")) {
    got = `a web page (HTTP ${status})`;
  } else {
    return undefined;
  }
  return `got ${got} instead of an answer from the Amund API. A sign-in page or proxy may be in front of it; check AMUND_ENDPOINT`;
}

/** `describeNonApiAnswer` for a `fetch` response. Browsers hide a redirect's status and headers. */
export function nonApiAnswer(resp: Response): string | undefined {
  const status = resp.type === "opaqueredirect" ? 302 : resp.status;
  return describeNonApiAnswer(
    status,
    resp.headers?.get("Content-Type"),
    resp.headers?.get("Location"),
  );
}
