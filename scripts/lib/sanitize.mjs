// Names whose value is a credential when they are assigned in .env files, shell, YAML, JSON or
// code: AWS_SECRET_ACCESS_KEY=..., "db_password": "...", MY_SERVICE_TOKEN: ... The credential
// word ends the name, so `tokenizer = ...` and `password_policy: ...` are not matched. The name
// length is bounded so a long run of name characters cannot make the scan quadratic.
const CREDENTIAL_NAME =
  "[A-Za-z0-9_.-]{0,64}(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)";

// An assigned value: a whole quoted string (spaces and punctuation included), or a bare word.
const QUOTED_VALUE = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;

// Values that only point at a secret, or show its shape, and stay readable: ${VAR}, $VAR, <key>,
// {{ secret }}, your-api-key, xxxx, ***, process.env.X, secrets.X, a function call, an
// UPPER_CASE variable name, or a TypeScript type (`accessToken: string`).
const REFERENCE_VALUE =
  /^(?:$|\[REDACTED|\$\{|\$\(|\$[A-Za-z_]|<|\{\{|%[A-Za-z_]|your[-_ ]|x{4}|\*{3}|\.{3}|(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|env|ENV|secrets|vars|System\.getenv)\b|[A-Za-z_$][\w$.]*\(|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|(?:string|number|boolean|any|unknown|undefined|null|never)$)/i;

function isReference(value) {
  return REFERENCE_VALUE.test(value.replace(/^["']|["']$/g, "").trim());
}

const SECRET_PATTERNS = [
  { label: "anthropic", regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { label: "openai", regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g },
  { label: "github", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { label: "github", regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  {
    label: "aws-access-key",
    regex: /\b(?:A3T[A-Z0-9]|AKIA|ASIA|AGPA|AIDA|AROA|AIPA)[A-Z0-9]{16}\b/g
  },
  {
    // An AWS secret access key is 40 base64 characters; it is found by the word before it.
    label: "aws-secret-key",
    regex: /(\b(?:aws[_-]?)?secret(?:[_-]?access)?(?:[_-]?key)?\b["']?[ \t]*[:=]?[ \t]*["']?)[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/gi,
    keep: 1
  },
  { label: "slack", regex: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { label: "slack-webhook", regex: /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]+/g },
  { label: "stripe", regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g },
  { label: "stripe", regex: /\bwhsec_[A-Za-z0-9+/=]{16,}/g },
  { label: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: "npm", regex: /\bnpm_[A-Za-z0-9]{36}\b/g },
  {
    label: "private-key",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
  },
  {
    label: "jwt",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._-]{10,}\.[A-Za-z0-9._-]{10,}\b/g
  },
  {
    label: "bearer",
    regex: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/g
  },
  {
    // Any Basic credential after an Authorization header, in any letter case and length.
    label: "basic-auth",
    regex: /(\bauthorization\b["']?[ \t]*[:=][ \t]*["']?basic[ \t]+)[A-Za-z0-9+/]+={0,2}/gi,
    keep: 1
  },
  { label: "basic-auth", regex: /(\bBasic[ \t]+)[A-Za-z0-9+/]{16,}={0,2}/g, keep: 1 },
  {
    // The password in a URL (postgres://user:password@host, redis://:password@host); the user
    // name stays.
    label: "url-password",
    // The scheme is at most 32 characters, so a long run of letters and dashes is scanned once.
    regex: /(\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/?#@]*:)[^\s/?#@]+(?=@)/gi,
    keep: 1
  },
  {
    label: "generic-secret",
    regex: new RegExp(String.raw`\b(?:api[_-]?key|secret|password|token)\b[ \t]*[:=][ \t]*(${QUOTED_VALUE}|[^"'\s]{8,})`, "gi"),
    replace: (match, value) => (isReference(value) ? match : "[REDACTED:generic-secret]")
  },
  {
    label: "secret-value",
    regex: new RegExp(String.raw`(\b${CREDENTIAL_NAME}["']?[ \t]*[:=][ \t]*)(${QUOTED_VALUE}|[^\s"',;]{6,})`, "gi"),
    replace: (match, name, value) => {
      if (isReference(value)) return match;
      const quote = /^["']/.test(value) ? value[0] : "";
      return `${name}${quote}[REDACTED:secret-value]${quote}`;
    }
  }
];

// A run of 32 or more key characters that mixes upper case, lower case and digits and looks
// random is treated as a credential even with no name next to it. Git hashes and UUIDs (no upper
// case) and long identifiers (no digits, or too regular) stay. `/` splits runs, so file paths
// and URLs are judged segment by segment; a 40-character run that contains `/` or `+` (the AWS
// secret key shape) is judged whole.
const LONG_TOKEN = /(?<![A-Za-z0-9+_-])[A-Za-z0-9+_-]{32,}={0,2}(?![A-Za-z0-9+_=-])/g;
const SLASHED_KEY = /(?<![A-Za-z0-9+/=_-])(?=[A-Za-z0-9+]*[/+])[A-Za-z0-9+/]{40}(?![A-Za-z0-9+/=_-])/g;
const MIN_TOKEN_ENTROPY = 4.3;

function shannonEntropy(text) {
  const counts = new Map();
  for (const ch of text) counts.set(ch, (counts.get(ch) || 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function looksRandom(token) {
  // Subresource-integrity and similar digests ("sha256-...") are not credentials.
  if (/^sha(?:1|256|384|512)-/i.test(token)) return false;
  if (!/[A-Z]/.test(token) || !/[a-z]/.test(token) || !/[0-9]/.test(token)) return false;
  return shannonEntropy(token) >= MIN_TOKEN_ENTROPY;
}

// Literal credentials registered at construction and stripped by exact match,
// covering a key or token the server echoes whose shape fits no pattern above.
const registeredSecrets = new Set();

export function registerSecret(value) {
  if (typeof value === "string" && value.trim().length > 0) {
    registeredSecrets.add(value.trim());
  }
}

export function normalizeText(text) {
  return String(text || "").replace(/\r\n/g, "\n");
}

export function truncateText(text, maxLength) {
  const normalized = normalizeText(text).trim();
  if (!maxLength || normalized.length <= maxLength) {
    return normalized;
  }

  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

/**
 * Cut `text` to at most `maxLength` characters, marker included, and say what was cut. A bare
 * "..." reads the same as the author's own ellipsis, so a reader could not tell it must query
 * for the rest.
 * @param describe (omitted: string, kept: string) => string - the marker for the cut
 */
export function truncateMarked(text, maxLength, describe) {
  const normalized = normalizeText(text).trim();
  if (!maxLength || normalized.length <= maxLength) {
    return normalized;
  }
  let keep = maxLength;
  for (;;) {
    const kept = normalized.slice(0, Math.max(0, keep)).trimEnd();
    const marked = `${kept} ${describe(normalized.slice(kept.length), kept)}`;
    if (marked.length <= maxLength || keep <= 0) {
      return marked;
    }
    keep -= marked.length - maxLength;
  }
}

/** The marker for a chunk cut short: how much of the stored text is left out, and where. */
export function chunkCutMarker(storedLength, keptLength, sourceId) {
  return `[truncated: ${storedLength - keptLength} more characters${sourceId ? `; source ${sourceId}` : ""}]`;
}

export function redactSecrets(text) {
  let redacted = normalizeText(text);

  for (const secret of registeredSecrets) {
    redacted = redacted.split(secret).join("[REDACTED:credential]");
  }

  for (const { label, regex, keep, replace } of SECRET_PATTERNS) {
    redacted = redacted.replace(
      regex,
      replace ?? ((match, ...groups) => `${keep ? groups[keep - 1] : ""}[REDACTED:${label}]`)
    );
  }

  const unlessOrdinary = (token) => (looksRandom(token) ? "[REDACTED:high-entropy]" : token);
  return redacted.replace(SLASHED_KEY, unlessOrdinary).replace(LONG_TOKEN, unlessOrdinary);
}

export function wasRedacted(original, redacted) {
  return normalizeText(original) !== normalizeText(redacted);
}

// Knowledge sources are ingested through `appKnowledge`, which carries each item
// as a structured envelope. The server indexes that envelope verbatim, so recall
// returns the whole JSON object as the chunk's content — internal ids, empty
// format slots, and duplicated metadata included, with the prose buried in
// `content.text`. Injecting that raw would spend the context budget on scaffolding
// and truncate the text it is supposed to deliver, so the envelope is unwrapped
// back to its prose. Anything that is not one of our envelopes is returned as-is.
export function unwrapAppKnowledgeEnvelope(text) {
  if (typeof text !== "string") {
    return "";
  }

  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.includes('"content"')) {
    return text;
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return text;
  }

  if (!parsed || typeof parsed !== "object") {
    return text;
  }

  const candidates = [parsed.content, parsed.content?.text, parsed.content?.markdown];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate;
    }
  }

  return text;
}
