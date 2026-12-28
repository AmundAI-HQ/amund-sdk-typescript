/**
 * Client-side PII redaction for the TypeScript SDK.
 *
 * Phase 6f Wave B G-02. Mirrors:
 *   - `apps/sdk/python/src/amund/redaction.py` (Python SDK)
 *   - `apps/api/apps/core/redaction/patterns.py` (server-side floor)
 *
 * The eight pattern catalogue is canonical across all three implementations.
 * The parity corpus at
 *   `openspec/changes/phase-6f-g02-pii-redaction/tests/parity_corpus.json`
 * pins identical input → output behaviour on every row.
 *
 * Redaction runs default-on inside the SDK process so that sensitive strings
 * never leave the customer's runtime. Customers can:
 *   - disable the whole SDK layer (`redaction.enabled = false`),
 *   - turn off non-mandatory built-ins (`disabledPatterns`),
 *   - inject custom regexes (`extraPatterns`).
 *
 * The four mandatory keys (`api_key_prefixed`, `jwt`, `credit_card`,
 * `ssn_us`) cannot be disabled at the SDK — attempting to do so throws at
 * `init()`. Disabling everything at the SDK still leaves the server-side
 * mandatory floor in place.
 */

/* ------------------------------------------------------------------------ */
/*  Pattern catalogue                                                        */
/* ------------------------------------------------------------------------ */

/**
 * Canonical pattern keys. The redactor walks them in this order; once a
 * substring is replaced by a `[REDACTED:...]` marker, later patterns see
 * the replacement and don't re-match digit/word fragments inside it.
 *
 * Order MUST match `apps/api/apps/core/redaction/patterns.py` and
 * `apps/sdk/python/.../redaction.py` so the parity corpus produces
 * identical output across implementations.
 */
export const PATTERN_ORDER: readonly string[] = [
  "api_key_prefixed",
  "jwt",
  "credit_card",
  "email",
  "phone_us",
  "phone_e164",
  "ssn_us",
  "ip_address",
  "aadhaar_in",
  "pan_in",
  "upi_in",
  "phone_in",
  // Last: the value-shaped patterns above are more specific, so a JWT inside
  // `authorization: Bearer eyJ...` gets its own tag before this one runs.
  "secret_assignment",
] as const;

/** Patterns that customers cannot disable at the SDK layer. */
export const MANDATORY_PATTERNS: ReadonlySet<string> = new Set([
  "api_key_prefixed",
  "jwt",
  "credit_card",
  "ssn_us",
]);

/** India PII pack (DPDP Act 2023). Aadhaar and PAN are also on by default. */
export const INDIA_PII_PATTERNS: ReadonlySet<string> = new Set([
  "aadhaar_in",
  "pan_in",
  "upi_in",
  "phone_in",
]);

/**
 * Patterns that ship disabled by default. Put a key in `extraPatterns`, beside your own
 * regexes, to turn one on (amund-agile#324).
 */
export const DEFAULT_OFF_PATTERNS: ReadonlySet<string> = new Set([
  "ip_address",
  "upi_in",
  "phone_in",
]);

/**
 * Short replacement keys. The replacement format is `[REDACTED:<short>]`.
 * `phone_us` and `phone_e164` collapse to `phone`.
 */
const SHORT_KEYS: Record<string, string> = {
  api_key_prefixed: "api_key",
  jwt: "jwt",
  credit_card: "credit_card",
  email: "email",
  phone_us: "phone",
  phone_e164: "phone",
  ssn_us: "ssn",
  ip_address: "ip",
  aadhaar_in: "aadhaar",
  pan_in: "pan",
  upi_in: "upi",
  phone_in: "phone",
  secret_assignment: "secret", // pragma: allowlist secret — a label, not a value
};

/**
 * Compiled regexes for each pattern. The `g` flag is required so the
 * `String.replace(regex, ...)` call walks the whole string. `i` flag is
 * applied where the canonical Python form is case-insensitive (email,
 * ip_address) for lowercase IPv6 + uppercase email parity.
 *
 * NB: the Luhn-validating credit_card pattern returns *candidate* matches;
 * `redactString` runs Luhn before deciding to replace.
 */
/**
 * Source for the `secret_assignment` pattern, exported so the diagnostics
 * channel can compile its own instance and apply it unconditionally (MHQ-973).
 *
 * Exported as a STRING, not a RegExp: a `g`-flagged RegExp carries `lastIndex`
 * state, and sharing one instance across call sites is a well-known way to get
 * intermittently-skipped matches.
 */
const SECRET_ASSIGNMENT_KEYS =
  "password|passwd|pwd|client[-_]?secret|secret[-_]?key|" +
  "private[-_]?key|access[-_]?key|api[-_]?key|auth[-_]?token|" +
  "access[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|" +
  "authorization|credentials?|" +
  // A key named exactly `token`, only when its value looks like a credential:
  // 16+ characters, no spaces, with a digit. Log-prob entries use the same key
  // for words (`"token": "Hello"`), and token counts are numbers.
  "(?<=[\"'])token(?=\\\\*[\"']\\s*:\\s*\\\\*[\"'](?=[^\\s\"'\\\\]*\\d)[A-Za-z0-9._~+/=-]{16})";

/**
 * The scheme word before the credential in an `Authorization` value. Without it the value
 * pattern takes the word and leaves the credential. Digest carries a list of parts instead.
 */
const AUTH_SCHEME =
  "(?:bearer\\s+|(?:basic|token|api[-_]?key)[ \\t]+" +
  '|digest[ \\t]+(?:\\w+=(?:\\\\*"[^"]*"|[^\\s,"\']+),[ \\t]*)*(?=\\w+=)\\w+=)?' +
  // Printed Python bytes: b'...'
  "(?:[bru]{1,2}(?=[\"']))?";
/**
 * A value inside JSON that is itself a JSON string: `\"` ends it, after any escaped
 * backslashes (four) or escaped quotes (three and a quote).
 */
const NESTED_JSON_VALUE = String.raw`\\"(?:[^"\\]|\\{4}|\\{3}"|\\{2}[^"\\])*\\"`;

export const SECRET_ASSIGNMENT_SOURCE =
  // Branch 1 (amund-agile#610): quoted key (plain, escaped or double-encoded
  // JSON / dict). Group 1 captures `<key><quote><sep><ws>` and group 2
  // captures the quote delimiter (`"`, `\"`, `\\\"`, `'`). The replacer keeps
  // group 1 and wraps `[REDACTED:secret]` in group 2 so JSON stays valid.
  // `\2[^"]*$` is a value that was cut before its closing quote.
  "((?:(?:" +
  SECRET_ASSIGNMENT_KEYS +
  ")|\\bsecret(?=(?:\\\\*\"|')\\s*=))" +
  "(\\\\*\"|')\\s*[=:]\\s*)" +
  AUTH_SCHEME +
  "(?:" +
  NESTED_JSON_VALUE +
  '|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|\\2[^"]*?(?<!\\\\)\\2|\\2[^"]*$|(?:\\[REDACTED:[a-z_]+\\]|[^\\s"\',}\\]])+)' +
  "|" +
  // Branch 2: unquoted key (`password=hunter2`, `client_secret: abcd1234`,
  // `authorization: Bearer ...`). Bare `secret` requires `=`, because with
  // `:` it is more often a marker (`k8s-secret: mounted`) than an assignment.
  "(?:(?:" +
  SECRET_ASSIGNMENT_KEYS +
  ")\\s*[=:]|\\bsecret\\s*=)" +
  "\\s*" +
  AUTH_SCHEME +
  '(?:"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|(\\\\+")[^"]*?(?<!\\\\)\\3|(?:\\[REDACTED:[a-z_]+\\]|[^\\s"\',}\\]])+)';

const SECRET_KEY_NAME_RE = new RegExp(`(?:${SECRET_ASSIGNMENT_KEYS})$`, "i");

const TOKEN_VALUE_RE = /^(?=\S*\d)[A-Za-z0-9._~+/=-]{16}/;

/** True when an object entry holds a secret, judged as the text pattern does. */
function isSecretEntry(key: string, value: unknown): boolean {
  if (key.toLowerCase() === "token") {
    return typeof value === "string" && TOKEN_VALUE_RE.test(value);
  }
  return SECRET_KEY_NAME_RE.test(key);
}

/** A secret-named JSON key whose value is an object or list. */
const SECRET_CONTAINER_SOURCE = `(?:${SECRET_ASSIGNMENT_KEYS})(\\\\*"|')\\s*:\\s*[\\[{]`;
const SECRET_CONTAINER_RE = new RegExp(SECRET_CONTAINER_SOURCE, "i");

/**
 * Replace an object or list under a secret-named JSON key, as a whole.
 *
 * `secret_assignment` would take only its opening bracket and leave the
 * contents. Works on text, so it also covers JSON that was shortened (no
 * closing bracket: everything to the end goes) and JSON inside a JSON string.
 */
function redactSecretContainers(s: string, replacement: string): string {
  const containerRe = new RegExp(SECRET_CONTAINER_SOURCE, "gi");
  let out = "";
  let pos = 0;
  for (;;) {
    containerRe.lastIndex = pos;
    const match = containerRe.exec(s);
    if (match === null) return out + s.slice(pos);
    const quote = match[1] ?? '"';
    // Backslashes before a quote at this nesting level: 0, 1, 3, ...
    const level = quote.length - 1;
    // A printed Python dict: whole strings in either quote, a quote that never closes, a bracket.
    const isRepr = quote === "'";
    const tokenRe = isRepr
      ? /'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|["'[\]{}]/g
      : /\\*"|[[\]{}]/g;
    tokenRe.lastIndex = containerRe.lastIndex;
    let depth = 1;
    let inString = false;
    let end = s.length;
    for (let token = tokenRe.exec(s); token !== null; token = tokenRe.exec(s)) {
      const text = token[0];
      if (isRepr && /^['"]/.test(text)) {
        if (text.length === 1) break; // cut inside a string: the rest of the text goes
      } else if (text.endsWith('"')) {
        if ((text.length - 1) % (2 * level + 2) === level) inString = !inString;
      } else if (!inString) {
        depth += text === "[" || text === "{" ? 1 : -1;
        if (depth === 0) {
          end = tokenRe.lastIndex;
          break;
        }
      }
    }
    out += s.slice(pos, containerRe.lastIndex - 1) + quote + replacement + quote;
    pos = end;
  }
}

/**
 * Replace secret assignments while preserving quoted keys and quote delimiters
 * in plain, escaped and double-encoded JSON (amund-agile#610).
 */
export function redactSecretAssignments(text: string): string {
  return text.replace(
    new RegExp(SECRET_ASSIGNMENT_SOURCE, "gi"),
    (_m, prefix: string | undefined, quote: string | undefined) => {
      if (prefix !== undefined && quote !== undefined) {
        return `${prefix}${quote}[REDACTED:secret]${quote}`;
      }
      return "[REDACTED:secret]";
    },
  );
}

const PATTERNS: Record<string, RegExp> = {
  api_key_prefixed: new RegExp(
    "\\b(?:" +
      "sk-[A-Za-z0-9_-]{20,}" +
      "|sk_(?:live|test)_[A-Za-z0-9]{20,}" +
      // WP-12 parity with the server: Stripe restricted keys and webhook
      // secrets, GitHub fine-grained PATs and Resend keys (`re_<id>_<secret>`,
      // which must carry a digit and an uppercase letter so snake_case
      // identifiers never match). `sk-ant-` / `sk-proj-` are covered by `sk-`.
      "|rk_(?:live|test)_[A-Za-z0-9]{20,}" +
      "|whsec_[A-Za-z0-9]{24,}" +
      "|github_pat_[A-Za-z0-9_]{30,}" +
      "|re_(?=[A-Za-z0-9_]{24,})(?=[A-Za-z0-9_]*\\d)(?=[A-Za-z0-9_]*[A-Z])" +
      "[A-Za-z0-9]+(?:_[A-Za-z0-9]+)?" +
      "|(?:mhq|av)_(?:pk_)?[\\s\\S]{0,48}_[A-Fa-f0-9]{64}" +
      "|mhq_[A-Za-z0-9]{20,}" +
      "|av_[A-Za-z0-9]{20,}" +
      "|ghp_[A-Za-z0-9]{36}" +
      "|gho_[A-Za-z0-9]{36}" +
      "|ghu_[A-Za-z0-9]{36}" +
      "|ghs_[A-Za-z0-9]{36}" +
      "|ghr_[A-Za-z0-9]{36}" +
      "|xox[bopsa]-[0-9A-Za-z\\-]{10,}" +
      "|(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASCA)[0-9A-Z]{16}" +
      ")\\b" +
      // Google, GitLab, npm, Hugging Face. A lookahead, not `\\b`: these may
      // end in "-".
      "|\\b(?:AIza[0-9A-Za-z_-]{35}|glpat-[0-9A-Za-z_-]{20,}|" +
      "npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,})(?![0-9A-Za-z_-])" +
      "|https://hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9/_-]{20,}" +
      // Signed URLs (AWS, Google Cloud, Azure).
      "|\\b(?:X-Amz-Signature|X-Amz-Security-Token|X-Goog-Signature)=[^&\\s\"'<>\\\\]+" +
      "|[?&]sig=[A-Za-z0-9%/+=_-]{20,}" +
      // A bare bearer token; a JWT keeps its own tag below.
      "|\\b[Bb]earer\\s+(?!eyJ)(?=[A-Za-z0-9._~+/-]*\\d)[A-Za-z0-9._~+/-]{20,}=*" +
      "|-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----(?:[^-]|-(?!----)){0,8000}" +
      "(?:-----END [A-Z ]{0,30}PRIVATE KEY-----)?" +
      // user:password@ in a URL.
      // (`http://host:3000?email=a@b.com` is a port and a query, not a password.)
      "|\\b(?!(?:http|ws)s?://[^\\s:/@\"'\\\\]{0,128}:\\d{1,5}\\?[\\w.\\[\\]-]+=)" +
      "[A-Za-z][A-Za-z0-9+.-]{1,20}://[^\\s:/@\"'\\\\]{0,128}:" +
      "[^\\s@/\"'\\\\]{1,256}@",
    "g",
  ),
  jwt: new RegExp(
    "\\beyJ[A-Za-z0-9_=-]{16,}\\.eyJ[A-Za-z0-9_=-]{16,}\\.[A-Za-z0-9_=-]{16,}\\b",
    "g",
  ),
  credit_card: new RegExp("\\b(?:\\d[ -]?){12,18}\\d\\b", "g"),
  email: new RegExp("\\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}\\b", "gi"),
  // The leading `(?<!\d)` and trailing `(?!\d)` lookarounds prevent
  // the phone matcher from carving a 10-digit substring out of a longer
  // continuous digit run (e.g., a 16-digit credit-card-shaped number that
  // failed Luhn). Without them, `1234567890123456` would emit a
  // `[REDACTED:phone]` for digits 7-16 even though the whole run was
  // never a real phone number. The canonical Python regex needs the same
  // shim — see redaction.py.
  phone_us: new RegExp(
    "(?<!\\d)(?:\\+?1[ \\-.])?\\(?[2-9]\\d{2}\\)?[ \\-.]?\\d{3}[ \\-.]?\\d{4}(?!\\d)",
    "g",
  ),
  phone_e164: new RegExp("(?<!\\d)\\+(?:[0-9][ \\-.]?){8,14}[0-9](?!\\d)", "g"),
  ssn_us: new RegExp(
    "\\b(?!000|666|9\\d{2})\\d{3}[ \\-.](?!00)\\d{2}[ \\-.](?!0000)\\d{4}\\b",
    "g",
  ),
  ip_address: new RegExp(
    "\\b(?:" +
      "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)" +
      "(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3}" +
      // amund-agile#603: IPv6 is 8 full groups or "::"-compressed. The old "2-7 groups"
      // form matched any HH:MM:SS time ("12:00:00") and redacted it.
      "|(?:[A-F0-9]{1,4}:){7}[A-F0-9]{1,4}" +
      "|(?:[A-F0-9]{1,4}:){1,7}(?::[A-F0-9]{1,4}){1,7}" +
      ")\\b" +
      // Leading "::" (::1, ::ffff:10.0.0.1): a lookbehind, as \b fails before ":".
      "|(?<![\\w:])::(?:[A-F0-9]{1,4}:){0,6}" +
      "(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)" +
      "(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3}|[A-F0-9]{1,4})\\b",
    "gi",
  ),
  // Aadhaar and PAN are on by default, UPI is opt-in (amund-agile#324). Aadhaar needs a valid
  // Verhoeff checksum. About 1 in 10 other 12-digit numbers pass it too, so a match may not be
  // part of a longer id, a decimal, a longer dashed number, an account id in an ARN or three years in a row. Both patterns may follow an escaped line
  // break, tab or character, as in JSON text.
  aadhaar_in: new RegExp(
    "(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrt])|(?<=\\\\u[0-9a-fA-F]{4}))(?<![0-9][.\\-])" +
      "(?!20[0-9]{2}[ \\-]20[0-9]{2}[ \\-]20[0-9]{2})" +
      "[2-9][0-9]{3}(?:[ \\-][0-9]{4}[ \\-][0-9]{4}|[0-9]{8})" +
      "(?![A-Za-z0-9_])(?![.\\-][0-9])",
    "g",
  ),
  // The 4th letter is the holder type (P person, C company, H family, F firm, ...).
  pan_in: new RegExp(
    "(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrt])|(?<=\\\\u[0-9a-fA-F]{4}))" +
      "[A-Z]{3}[ABCFGHJLPT][A-Z][0-9]{4}[A-Z](?![A-Za-z0-9_])",
    "g",
  ),
  upi_in: new RegExp(
    "\\b[A-Za-z0-9._-]+@(?:" +
      "ok(?:axis|hdfcbank|icici|sbi)|ybl|ibl|axl|paytm|upi|apl|pingpay|" +
      "icici|sbi|hdfcbank|axisbank|kotak|indus|federal|yesbank|barodampay|" +
      "aubank|idfcbank|rbl|hsbc|citi|dbs|sc|jupiteraxis|slice|ikwik|" +
      "airtel|jio|postbank|freecharge|mobikwik|amazonpay|rapl|" +
      "waaxis|wahdfcbank|waicici|wasbi|pnb|boi|cnrb|unionbank|indianbank|" +
      "kvb|sib|bandhan|equitas|mahb|tjsb|dlb|kbl|ujjivan|fbl|payzapp|" +
      "abfspay|fam|naviaxis|ptaxis|pthdfc|ptsbi|ptyes|yapl|superyes|" +
      "timecosmos|tapicici" +
      ")\\b(?!\\.[A-Za-z])",
    "gi",
  ),
  // Indian mobile: 10 digits starting 6-9, optional +91, 91 or 0 in front, optional space or
  // dash in the middle. Opt-in: "98765 43210" is also two 5-digit numbers side by side.
  // The last part leaves the account ID of an ARN alone.
  phone_in: new RegExp(
    "(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrt])|(?<=\\\\u[0-9a-fA-F]{4}))(?<![0-9][.\\-])" +
      "(?:\\+?91[ \\-]?|0[ \\-]?)?[6-9][0-9]{4}[ \\-]?[0-9]{5}" +
      "(?![A-Za-z0-9_])(?![.\\-][0-9])(?!:[a-z])",
    "g",
  ),
  // MHQ-973 — key-context secret assignment. Every pattern above is
  // VALUE-shaped: it recognises a credential by its own format. That cannot
  // catch `password=hunter2` — `hunter2` is an ordinary word, and only the KEY
  // marks it as a secret.
  //
  // Deliberately excludes a bare `token`: this is an LLM-observability SDK, and
  // `input_tokens=100` / `max_tokens=4096` are core telemetry. Only unambiguous
  // `*_token` compounds match. No leading `\\b` either, so `PGPASSWORD=` and
  // `MYSQL_PWD=` are caught; the `[=:]` anchor is what prevents false positives.
  secret_assignment: new RegExp(SECRET_ASSIGNMENT_SOURCE, "gi"),
};

/* ------------------------------------------------------------------------ */
/*  Configuration                                                            */
/* ------------------------------------------------------------------------ */

/** Public SDK option. Mirrors `redaction` in `init()`. */
export interface RedactionOptions {
  /** Master switch. Default: `true`. */
  enabled?: boolean;
  /** Pattern keys to selectively disable (mandatory keys rejected). */
  disabledPatterns?: string[];
  /**
   * Your own regex strings (ECMAScript syntax). The key of an optional built-in
   * (`"phone_in"`, `"upi_in"`) turns that pattern on.
   */
  extraPatterns?: string[];
}

/** Validated, frozen config fed into `redactString` / `redactValue`. */
export interface RedactionConfig {
  enabled: boolean;
  /** Keys actually applied, in stable order. */
  enabledPatterns: ReadonlySet<string>;
  /** Custom compiled regexes — applied last, with `[REDACTED:custom]`. */
  extraCompiled: readonly RegExp[];
}

/** Hard caps mirroring server-side validation. */
const EXTRA_PATTERN_CAP = 10;
const EXTRA_PATTERN_CHAR_CAP = 256;

/**
 * Validate raw user options and return a normalised config. Throws on:
 *   - disabling a mandatory pattern,
 *   - more than 10 extra patterns,
 *   - any extra pattern over 256 chars,
 *   - any extra pattern that fails to compile via `new RegExp(...)`.
 *
 * `enabled = false` short-circuits — no patterns are applied.
 */
export function buildRedactionConfig(options?: RedactionOptions): RedactionConfig {
  const opts = options ?? {};
  const enabled = opts.enabled !== false;

  // Custom regex validation (runs even when built-ins are disabled so
  // `enabled: false` + `extraPatterns` still enforces customer rules).
  const allExtras = opts.extraPatterns ?? [];
  const optedIn = PATTERN_ORDER.filter(
    (key) => DEFAULT_OFF_PATTERNS.has(key) && allExtras.includes(key),
  );
  const extraInput = allExtras.filter((raw) => !optedIn.includes(raw));
  if (extraInput.length > EXTRA_PATTERN_CAP) {
    throw new Error(
      `too many redaction extra patterns: ${extraInput.length} (max ${EXTRA_PATTERN_CAP})`,
    );
  }
  const extraCompiled: RegExp[] = [];
  for (const raw of extraInput) {
    if (typeof raw !== "string") {
      throw new Error(`redaction extra pattern must be a string, got ${typeof raw}`);
    }
    if (raw.length > EXTRA_PATTERN_CHAR_CAP) {
      throw new Error(`redaction extra pattern exceeds ${EXTRA_PATTERN_CHAR_CAP} chars`);
    }
    let compiled: RegExp;
    try {
      compiled = new RegExp(raw, "g");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`redaction extra pattern failed to compile: ${JSON.stringify(raw)} — ${msg}`);
    }
    extraCompiled.push(compiled);
  }

  if (!enabled) {
    // The built-ins are off, except the ones the caller asked for by name.
    return {
      enabled: optedIn.length > 0,
      enabledPatterns: new Set(optedIn),
      extraCompiled,
    };
  }

  // Mandatory-pattern lock-down.
  const disabled = new Set(opts.disabledPatterns ?? []);
  for (const key of disabled) {
    if (MANDATORY_PATTERNS.has(key)) {
      throw new Error(`redaction pattern '${key}' cannot be disabled (server-side mandatory)`);
    }
  }

  // Active set: every catalogue key NOT in default-off NOT in disabled.
  const active = new Set<string>();
  for (const key of PATTERN_ORDER) {
    if (optedIn.includes(key)) active.add(key);
    if (DEFAULT_OFF_PATTERNS.has(key)) continue;
    if (disabled.has(key)) continue;
    active.add(key);
  }
  return {
    enabled: true,
    enabledPatterns: active,
    extraCompiled,
  };
}

/* ------------------------------------------------------------------------ */
/*  Luhn check                                                               */
/* ------------------------------------------------------------------------ */

/** Standard mod-10 Luhn check on the digits of `s` (ignores spaces/dashes). */
function luhnValid(s: string): boolean {
  let sum = 0;
  let alt = false;
  let digits = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    const ch = s.charCodeAt(i);
    if (ch < 48 || ch > 57) continue; // skip non-digits (spaces, dashes)
    let n = ch - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
    digits++;
  }
  if (digits < 13 || digits > 19) return false;
  return sum % 10 === 0;
}

/* ------------------------------------------------------------------------ */
/*  Verhoeff check (Indian Aadhaar)                                          */
/* ------------------------------------------------------------------------ */

const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function verhoeffValid(s: string): boolean {
  const digits = s.replace(/\D/g, "");
  if (digits.length !== 12 || digits[0] === "0" || digits[0] === "1") return false;
  let c = 0;
  for (let i = 0; i < digits.length; i++) {
    const ch = digits.charCodeAt(digits.length - 1 - i) - 48;
    c = VERHOEFF_D[c]![VERHOEFF_P[i % 8]![ch]!]!;
  }
  return c === 0;
}

/**
 * Replace the 12-digit matches that pass Verhoeff. Not `replace()`: a year right before the
 * number, as in `12/05/2001 2341 2345 1235`, must not hide it. An AWS account id inside an
 * ARN stays.
 */
const ARN_START = /arn:[^:\s]*:[^:\s]*:[^:\s]*:$/;
function subAadhaar(s: string, re: RegExp, replacement: string): string {
  let out = "";
  let kept = 0;
  re.lastIndex = 0;
  for (let m = re.exec(s); m !== null; m = re.exec(s)) {
    if (verhoeffValid(m[0]) && !ARN_START.test(s.slice(Math.max(0, m.index - 80), m.index))) {
      out += s.slice(kept, m.index) + replacement;
      kept = re.lastIndex;
    } else if (m[0].startsWith("20")) {
      re.lastIndex = m.index + 4;
    }
  }
  return out + s.slice(kept);
}

/* ------------------------------------------------------------------------ */
/*  String redactor                                                          */
/* ------------------------------------------------------------------------ */

/**
 * Internal: compute the active enabled set when callers pass an explicit
 * `enabledPatterns` (parity-corpus tests do this) vs. defaults.
 */
function resolveEnabled(
  config: RedactionConfig,
  override?: ReadonlySet<string>,
): ReadonlySet<string> {
  if (override !== undefined) return override;
  return config.enabledPatterns;
}

// MHQ-1412: identifiers are not PII. A UUID or a long hex id (trace/span ids,
// vector-store document ids) often contains a 10+ digit run, which the phone
// and card patterns carved out of the middle (`bc41d39b-...-0c[REDACTED:phone]`),
// corrupting ids that exist to be joined on. Id-shaped tokens are set aside
// while the digit-run patterns run and restored afterwards. A hex id must
// contain at least one letter, so an all-digit run (a card number) is never
// shielded; API-key/JWT/secret patterns always see the full text. Mirrors
// `apps/sdk/python/src/amund/_internal/redaction.py` and the server.
const ID_SHIELDED_PATTERNS: ReadonlySet<string> = new Set([
  "credit_card",
  "phone_us",
  "phone_e164",
  "ssn_us",
  "aadhaar_in",
  "phone_in",
]);
const ID_TOKEN = new RegExp(
  "(?<![\\w@.])(?:" +
    "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" +
    "|(?=[0-9a-fA-F]*[a-fA-F])(?=[0-9a-fA-F]*[0-9])[0-9a-fA-F]{16,64}" +
    ")(?![0-9A-Za-z])(?![\\w.+\\-]*@)(?!\\.[A-Za-z]{2,})",
  "g",
);
/** Amazon order numbers. The first ten digits read as a phone number. */
const AMAZON_ORDER = /(?<![0-9+.\-])[0-9]{3}-[0-9]{7}-[0-9]{7}(?![0-9]|[.\-][0-9])/g;
/**
 * Prefix and length of the card networks, checked together with Luhn on a record key: one in ten
 * long numbers passes Luhn by chance. The Python SDK has the same list.
 */
const CARD_FORMAT = new RegExp(
  "^(?:4(?:[0-9]{15}|[0-9]{18})" + // Visa
    "|(?:5[1-5][0-9]{2}|222[1-9]|22[3-9][0-9]|2[3-6][0-9]{2}|27[01][0-9]|2720)[0-9]{12}" + // Mastercard
    "|3[47][0-9]{13}" + // American Express
    "|3(?:0[0-5]|09|[689][0-9])[0-9]{11}(?:[0-9]{2})?" + // Diners Club
    // Discover, UnionPay, RuPay, JCB, Mir
    "|(?:6[025][0-9]{2}|64[4-9][0-9]|8[12][0-9]{2}|508[0-9]|35(?:2[89]|[3-8][0-9])|220[0-4])[0-9]{12,15}" +
    "|(?:5018|5020|5038|5893|6304|6759|676[1-3])[0-9]{12,15})$", // Maestro
);
const ID_PLACEHOLDER_RE = /\uE000amund-id-(\d+)\uE000/g;

function shieldIds(s: string, out: string[], recordKey: boolean): string {
  if (s.includes("\uE000")) return s;
  ID_TOKEN.lastIndex = 0;
  const shield = (m: string) => {
    out.push(m);
    return `\uE000amund-id-${out.length - 1}\uE000`;
  };
  const shielded = s.replace(ID_TOKEN, shield);
  return recordKey ? shielded.replace(AMAZON_ORDER, shield) : shielded;
}

function unshieldIds(s: string, ids: readonly string[]): string {
  ID_PLACEHOLDER_RE.lastIndex = 0;
  return s.replace(ID_PLACEHOLDER_RE, (_m, i: string) => ids[Number(i)] ?? _m);
}

/**
 * Core redactor: walk patterns in canonical order, replace matches.
 *
 * `enabledOverride` allows tests (and the parity corpus) to specify an
 * exact enabled set, bypassing the config's default-on/off decisions.
 *
 * Customers calling through the SDK never see the override path — they
 * always pass through `RedactionConfig.enabledPatterns`.
 */
export function redactString(
  s: string,
  config: RedactionConfig,
  enabledOverride?: ReadonlySet<string>,
  recordKey = false,
): string {
  if (!config.enabled && config.extraCompiled.length === 0 && enabledOverride === undefined) {
    return s;
  }
  if (s.length === 0) return s;

  let out = s;

  if (config.enabled || enabledOverride !== undefined) {
    const enabled = resolveEnabled(config, enabledOverride);
    for (const key of PATTERN_ORDER) {
      if (!enabled.has(key)) continue;
      const re = PATTERNS[key];
      if (re === undefined) continue;
      // Reset `lastIndex` defensively (shared global regex state).
      re.lastIndex = 0;
      const replacement = `[REDACTED:${SHORT_KEYS[key]}]`;
      // Only the digit-run patterns are kept off identifiers (MHQ-1412).
      const protectedIds: string[] = [];
      let text = ID_SHIELDED_PATTERNS.has(key) ? shieldIds(out, protectedIds, recordKey) : out;
      if (key === "credit_card") {
        text = text.replace(re, (m) =>
          luhnValid(m) && (!recordKey || CARD_FORMAT.test(m.replace(/[^0-9]/g, "")))
            ? replacement
            : m,
        );
      } else if (key === "aadhaar_in") {
        text = subAadhaar(text, re, replacement);
      } else if (key === "phone_us" && recordKey) {
        text = text.replace(re, (m) => (/^[0-9]{10}$/.test(m) ? m : replacement));
      } else if (key === "secret_assignment") {
        text = redactSecretContainers(text, replacement).replace(
          re,
          (_m, prefix: string | undefined, quote: string | undefined) => {
            if (prefix !== undefined && quote !== undefined) {
              return `${prefix}${quote}${replacement}${quote}`;
            }
            return replacement;
          },
        );
      } else {
        text = text.replace(re, replacement);
      }
      out = protectedIds.length > 0 ? unshieldIds(text, protectedIds) : text;
    }
  }

  // Custom patterns last.
  for (const re of config.extraCompiled) {
    re.lastIndex = 0;
    out = out.replace(re, "[REDACTED:custom]");
  }

  return out;
}

/* ------------------------------------------------------------------------ */
/*  JSON walker                                                              */
/* ------------------------------------------------------------------------ */

/**
 * Maximum nesting depth walked. Matches the server
 * (`apps.core.redaction.services.MAX_JSON_DEPTH`) and the ingest limit: a
 * top-level value is depth 0 and a string inside 64 nested containers is depth
 * 64, which is still walked.
 */
export const MAX_DEPTH = 64;
/** Replaces a node nested deeper than `MAX_DEPTH` (same marker as the server). */
export const DEPTH_MARKER = "[REDACTED:depth]";

/**
 * Recursively redact string leaves inside an arbitrary JSON-like value.
 * Booleans, nulls, undefined are passed through untouched; numbers and bigints
 * are passed through except under secret keys (where they are redacted).
 * Recursion is bounded at `MAX_DEPTH` to defend against pathological
 * payloads — anything nested deeper becomes `DEPTH_MARKER` (fail closed, like
 * the server) instead of being passed through unredacted.
 *
 * Arrays return new arrays; plain objects return new shallow-cloned
 * objects; non-plain objects (Date, Map, etc.) are returned as-is so we
 * don't accidentally serialise customer-internal types.
 */
export function redactValue(
  value: unknown,
  config: RedactionConfig,
  depth = 0,
  underSecretKey = false,
): unknown {
  if (!config.enabled && config.extraCompiled.length === 0) return value;
  if (depth > MAX_DEPTH) return DEPTH_MARKER;
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (underSecretKey && config.enabled && config.enabledPatterns.has("secret_assignment")) {
      return "[REDACTED:secret]";
    }
    return redactString(value, config);
  }
  if (typeof value === "boolean") return value;
  if (typeof value === "number" || typeof value === "bigint") {
    if (underSecretKey && config.enabled && config.enabledPatterns.has("secret_assignment")) {
      return "[REDACTED:secret]";
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, config, depth + 1, underSecretKey));
  }

  // Only walk plain objects (prototype is Object.prototype or null).
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const childSecret = underSecretKey || isSecretEntry(k, v);
        out[k] = redactValue(v, config, depth + 1, childSecret);
      }
      return out;
    }
  }

  return value;
}

/**
 * Redact a record key value, leaving order numbers as they are.
 *
 * Order numbers can look like US phone numbers or pass the card check, and replacing them
 * turned different orders into the same text. Kept: a plain 10-digit number, an Amazon order
 * number, and a long number without the prefix and length of a real card. Everything else is
 * still removed: phone numbers written with `+`, spaces or punctuation, cards, SSNs, emails,
 * secrets and the customer's own patterns.
 */
export function redactRecordKey(value: string, config: RedactionConfig): string {
  return redactString(value, config, undefined, true);
}

/**
 * The config for ids that outcomes, threads and users are matched on. The server keeps them as
 * sent, so an order number that looks like an Aadhaar number or a PAN must stay whole.
 */
export function idRedactionConfig(config: RedactionConfig): RedactionConfig {
  const enabledPatterns = new Set(
    [...config.enabledPatterns].filter((key) => !INDIA_PII_PATTERNS.has(key)),
  );
  return { ...config, enabledPatterns };
}

/* ------------------------------------------------------------------------ */
/*  JSON text                                                                */
/* ------------------------------------------------------------------------ */

/**
 * Redact a string that may be serialized JSON. When a key such as
 * `credentials` holds an object or list, matching the key in the text would
 * replace only the opening brace, so the payload is parsed and walked. Only
 * then, because parsing rounds integers above 2^53.
 */
export function redactJsonText(value: string, config: RedactionConfig): string {
  const out = redactMaybeJson(value, config);
  if (out === value || !/^[[{]/.test(value) || isJson(out) || !isJson(value)) return out;
  // A match took part of an escape: in `\na@b.com` the email pattern takes the "n".
  // Redact those strings unescaped, then the whole text again, so nothing is missed.
  let again = redactMaybeJson(redactEscaped(value, config), config);
  if (!isJson(again)) again = quoteMarkers(again.replace(BROKEN_ESCAPE, "$1"));
  return isJson(again) ? again : out;
}

const ESCAPED_STRING = /"[^"\\]*(?:\\.[^"\\]*)*"/g;
/** The start of an escape whose end a marker replaced, after any whole `\\` pairs. */
const BROKEN_ESCAPE = /(?<!\\)((?:\\\\)*)\\(?:u[0-9a-fA-F]{0,3})?(?=\[REDACTED:)/g;

/**
 * Redact each JSON string that has an escape such as `\n`, without its escapes. Not one with
 * only `\u00e9` escapes, as in the Python SDK.
 */
function redactEscaped(text: string, config: RedactionConfig): string {
  return text.replace(ESCAPED_STRING, (quoted) => {
    if (!/\\[^u]/.test(quoted)) return quoted;
    const plain = JSON.parse(quoted) as string;
    const redacted = redactString(plain, config);
    return redacted === plain ? quoted : JSON.stringify(redacted);
  });
}

function redactMaybeJson(value: string, config: RedactionConfig): string {
  if (!/^[[{]/.test(value)) return redactString(value, config);
  if (SECRET_CONTAINER_RE.test(value)) {
    try {
      const walked = JSON.stringify(redactValue(JSON.parse(value), config));
      const enabledPatterns = new Set(config.enabledPatterns);
      enabledPatterns.delete("secret_assignment");
      return quoteMarkers(redactString(walked, { ...config, enabledPatterns }));
    } catch {
      // Shortened or not JSON: fall through to the text patterns.
    }
  }
  const out = redactString(value, config);
  return out === value ? out : quoteMarkers(out);
}

// The closing quote is optional: cut-off text must not be scanned again and again.
const BARE_MARKER =
  /("[^"\\]*(?:\\.[^"\\]*)*"?)|[-+.0-9eE]{0,40}(\[REDACTED:[a-z_]+\])[-+.0-9eE]{0,40}/g;

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Make redacted JSON text readable again. A marker that replaced a bare number has no quotes,
 * and the server drops a payload it cannot read. Text that is not JSON either way comes back
 * as it was.
 */
export function quoteMarkers(text: string): string {
  if (isJson(text)) return text;
  const quoted = text.replace(BARE_MARKER, (_m, str?: string, marker?: string) =>
    str !== undefined ? str : `"${marker}"`,
  );
  return isJson(quoted) ? quoted : text;
}

/* ------------------------------------------------------------------------ */
/*  Redact before shortening                                                 */
/* ------------------------------------------------------------------------ */

/** Longest secret that is still recognised when it starts just before a cut. */
const CUT_SLACK = 4096;
/** How far past the first window to look when redaction shrinks the text. */
const CUT_MAX_GROWTH = 4;

let cutConfig: RedactionConfig | null = null;

/** Pushed by `setRedactionConfig`, so this module needs no import of tracing. */
export function setCutRedactionConfig(config: RedactionConfig): void {
  cutConfig = config;
}

/**
 * Redact text that is about to be shortened to `limit`.
 *
 * The exporter redacts what is sent, but by then a secret split by the cut no
 * longer matches its pattern. Call this only when shortening, right before the
 * slice: it looks at the kept part plus `CUT_SLACK` characters, and further
 * (up to `CUT_MAX_GROWTH` times that) only when redaction leaves less than
 * `limit`, so the cost does not grow with the payload.
 */
export function redactForCut(text: string, limit: number): string {
  cutConfig ??= buildRedactionConfig();
  if (!cutConfig.enabled && cutConfig.extraCompiled.length === 0) return text;
  const first = limit + CUT_SLACK;
  for (let size = first; ; size *= 2) {
    let out = redactString(text.slice(0, size), cutConfig);
    if (size >= text.length) return out;
    // The window's own tail may hold half a secret. Redaction can shift it left,
    // so drop it rather than rely on the caller's limit.
    out = out.slice(0, Math.max(out.length - CUT_SLACK, 0));
    if (out.length >= limit || size >= first * CUT_MAX_GROWTH) return out;
  }
}
