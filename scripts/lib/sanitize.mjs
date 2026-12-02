// Names whose value is a credential when they are assigned in .env files, shell, YAML, JSON or
// code: AWS_SECRET_ACCESS_KEY=..., "db_password": "...", MY_SERVICE_TOKEN: ... The credential
// word ends the name, so `tokenizer = ...` and `password_policy: ...` are not matched. The name
// length is bounded so a long run of name characters cannot make the scan quadratic.
const CREDENTIAL_NAME =
  "[A-Za-z0-9_.-]{0,64}(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)";

// An assigned value: a whole quoted string of any length (spaces and punctuation included), or a
// bare word of 4 or more characters up to the next space. A bare word keeps its punctuation,
// parentheses included, except a comma or semicolon that starts the next assignment or shell
// command (`token=$X;password=...`, `f(password=x,retries=3)`, `...;export FOO=1`).
const QUOTED_VALUE = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;
const NEXT_STATEMENT = String.raw`[ \t]*(?:[A-Za-z_][\w.-]{0,64}[ \t]*[:=]|(?:export|unset|set|then|fi|do|done|echo|cd)\b)`;
const BARE_VALUE = String.raw`(?:[^\s"',;]|[,;](?!${NEXT_STATEMENT})){4,}`;
// A line that starts with a (quoted or bare, one- or multi-word) YAML key: `algorithm: bcrypt`,
// `"token": ...`, `public key format: pem`. A `#` starts a comment, so `hunter2 # note: x` is a
// value with a comment, not a key.
const YAML_KEY_LINE = String.raw`["']?[^\n:#"']+["']?:(?:[ \t]|$)`;
// What follows `name =` or `name:`: the value on the same line, a quoted value on the next line
// (JSON, code), or an indented bare value on the next line (YAML). A bare value on the next,
// unindented line belongs to another setting (`DB_PASSWORD=` then `DB_HOST=...`), and an indented
// line that starts with a YAML key (`password:` then `  algorithm: bcrypt`) is a nested setting.
// A comment after a value (`hunter2 # note: rotate`) does not make the line a key.
const ASSIGNED_VALUE = String.raw`(?:[ \t]*(${QUOTED_VALUE}|${BARE_VALUE})|[ \t]*\r?\n[ \t]*(?!${YAML_KEY_LINE})(${QUOTED_VALUE})|[ \t]*\r?\n[ \t]+(?!${YAML_KEY_LINE})(${BARE_VALUE}))`;

// Values that only show where a secret is or what it looks like stay readable, quoted or not:
// ${VAR}, $(cmd), <key>, {{ secret }}, %VAR%, your-api-key, xxxx, ***, ...
const PLACEHOLDER_VALUE = /^(?:$|\[REDACTED|\$\{|\$\(|<|\{\{|%[A-Za-z_]|your[-_ ]|x{4}|\*{3}|\.{3})/i;
// Unquoted code that reads a secret from somewhere else stays too: $VAR, process.env.X,
// process.env['X'], os.environ[...], getenv(...), a whole function call `name(args)`, `await` /
// `new` before one, a type (`accessToken: string`, `password: str`), or a boolean. A lookup or
// call must be closed, or end right at its `[` / `(` (a quoted argument follows, which ends the
// bare value), so a literal that only starts like one (`ab(cdef`) is redacted. A quoted value is
// a literal, so these never apply to it.
const CODE_REFERENCE =
  /^(?:\$[A-Za-z_]|(?:process\.env|import\.meta\.env)(?:\.[A-Za-z_]|\[[^\]]+\]|\[$)|os\.environ(?:\[[^\]]+\]|\[$|\.get\([^)]*\)|\.get\($)|(?:os\.getenv|getenv|System\.getenv)\((?:[^)]*\)|$)|[A-Za-z_$][\w$.]*\((?:[^()]*\)[;,)]*)?$|(?:await|new|yield|typeof)$|(?:string|number|boolean|any|unknown|undefined|null|never|str|int|float|bool|bytes|None|Optional\[\w+\]|true|false|yes|no|on|off|nil)$)/;
// An unquoted UPPER_CASE name with an underscore (`password: DB_PASSWORD`) is a variable. The
// check is case-sensitive: `correct_horse_battery_staple` is a password.
const UPPER_CASE_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

function isReference(value) {
  const quoted = /^["']/.test(value);
  const inner = (quoted ? value.slice(1, -1) : value.slice(0, value.length - codeTail(value).length)).trim();
  if (PLACEHOLDER_VALUE.test(inner)) return true;
  // A quoted word of 1 to 3 lowercase letters is a code literal (`const token = "if"`).
  if (quoted) return /^[a-z]{1,3}$/.test(inner);
  return CODE_REFERENCE.test(inner) || UPPER_CASE_NAME.test(inner);
}

/** The `)` characters at the end of `value` that no `(` in it opened. */
function unopenedClosers(value) {
  const trailing = /\)+$/.exec(value)?.[0] ?? "";
  const opened = (value.match(/\(/g) || []).length;
  const closed = (value.match(/\)/g) || []).length;
  return trailing.slice(0, Math.max(0, Math.min(trailing.length, closed - opened)));
}

/**
 * The end of a bare value that belongs to the code around it: closing parentheses the value
 * never opened and the separators next to them (`str):` in `def f(password: str):`).
 */
function codeTail(value) {
  let rest = value;
  for (;;) {
    const punctuation = /[,;:]+$/.exec(rest)?.[0] ?? "";
    const closers = unopenedClosers(rest.slice(0, rest.length - punctuation.length));
    if (!closers && !punctuation) break;
    if (!closers) {
      rest = rest.slice(0, rest.length - punctuation.length);
      break;
    }
    rest = rest.slice(0, rest.length - punctuation.length - closers.length);
  }
  return value.slice(rest.length);
}

/** The assigned value from the ASSIGNED_VALUE groups, with the text between the separator and it. */
function assigned(match, groups) {
  const value = groups.find((group) => group !== undefined);
  return { value, lead: match.slice(0, match.lastIndexOf(value)) };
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
    // An AWS secret access key is 40 base64 characters; it is found by the word before it. Any
    // 32 to 64 character base64 run right after "secret" is treated the same way.
    label: "aws-secret-key",
    regex: /(\b(?:aws[_-]?)?secret(?:[_-]?access)?(?:[_-]?key)?\b["']?[ \t]*[:=]?[ \t]*["']?)[A-Za-z0-9/+]{32,64}(?![A-Za-z0-9/+=])/gi,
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
    regex: new RegExp(String.raw`\b(?:api[_-]?key|secret|password|token)\b[ \t]*[:=]${ASSIGNED_VALUE}`, "gi"),
    replace: (match, ...groups) => {
      const { value } = assigned(match, groups.slice(0, 3));
      if (isReference(value)) return match;
      return `[REDACTED:generic-secret]${/^["']/.test(value) ? "" : codeTail(value)}`;
    }
  },
  {
    label: "secret-value",
    regex: new RegExp(String.raw`\b${CREDENTIAL_NAME}["']?[ \t]*[:=]${ASSIGNED_VALUE}`, "gi"),
    replace: (match, ...groups) => {
      const { value, lead } = assigned(match, groups.slice(0, 3));
      if (isReference(value)) return match;
      const quote = /^["']/.test(value) ? value[0] : "";
      // Closing parentheses at the end that the value never opened belong to the code around it
      // (`connect(password=x)`); they stay after the marker.
      const closing = quote ? "" : codeTail(value);
      return `${lead}${quote}[REDACTED:secret-value]${quote}${closing}`;
    }
  }
];

// A run of 32 or more key characters that mixes upper case, lower case and digits, has high
// entropy and switches often between upper case, lower case and digits is treated as a
// credential even with no name next to it. Generated keys switch at about every other character;
// identifiers, file names and paths switch only at word boundaries (GraphQLv2/HTTPClientFactory,
// convertRGB24ToRGBA32WithoutAlphaChannel) and stay. Git hashes and UUIDs (no upper case) stay,
// and integrity digests (sha512-...) are skipped whole. A run with `/` (Base64 or a path) is
// judged whole first, then each segment of 32 or more characters on its own, so a key inside a
// path is still found.
const ENTROPY_SCAN = new RegExp(
  [
    String.raw`(\bsha(?:1|256|384|512)-[A-Za-z0-9+/]+={0,2})`,
    String.raw`(?<![A-Za-z0-9+/=_.-])([A-Za-z0-9+/]{32,}={0,2})(?![A-Za-z0-9+/=_-]|\.[A-Za-z])`,
    String.raw`(?<![A-Za-z0-9+_-])([A-Za-z0-9+_-]{32,}={0,2})(?![A-Za-z0-9+_=-])`
  ].join("|"),
  "g"
);
const MIN_TOKEN_ENTROPY = 4.3;
const MIN_CLASS_SWITCH_RATE = 0.32;

function classSwitchRate(token) {
  const letters = token.replace(/[^A-Za-z0-9]/g, "");
  const kind = (ch) => (ch >= "a" && ch <= "z" ? 0 : ch >= "A" && ch <= "Z" ? 1 : 2);
  let switches = 0;
  for (let i = 1; i < letters.length; i++) {
    if (kind(letters[i]) !== kind(letters[i - 1])) switches++;
  }
  return letters.length > 1 ? switches / (letters.length - 1) : 0;
}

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
  return shannonEntropy(token) >= MIN_TOKEN_ENTROPY && classSwitchRate(token) >= MIN_CLASS_SWITCH_RATE;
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

  return redacted.replace(ENTROPY_SCAN, (match, digest, slashed, plain) => {
    if (digest) return match;
    if (plain) return looksRandom(plain) ? "[REDACTED:high-entropy]" : match;
    if (looksRandom(slashed)) return "[REDACTED:high-entropy]";
    return match.replace(/[^/]{32,}/g, (segment) => (looksRandom(segment) ? "[REDACTED:high-entropy]" : segment));
  });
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
