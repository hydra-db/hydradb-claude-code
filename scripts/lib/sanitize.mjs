// Redaction contract. redactSecrets removes these formats before text leaves the machine. Each
// format has a case in tests/engine.test.mjs: "redaction removes every common secret shape"
// (SECRETS) proves the removal, "keeps the references and code" proves what stays, and "stays
// fast" proves linear time.
// 1. Provider tokens by prefix: Anthropic sk-ant-, OpenAI sk-/sk-proj-/sk-svcacct-/sk-admin-,
//    GitHub ghp_/gho_/ghu_/ghs_/ghr_/github_pat_, AWS key ids (AKIA, ASIA, ...), Slack xox*- and
//    hooks.slack.com URLs, Stripe sk_/rk_ live/test and whsec_, Google AIza, npm_, JWTs.
// 2. PEM private key blocks (-----BEGIN ... PRIVATE KEY-----).
// 3. Authorization values: Bearer tokens and Basic credentials (any case, any length).
// 4. The password in a URL (scheme://user:password@host, scheme://:password@host).
// 5. An AWS-style secret: 32-64 Base64 characters after the word "secret".
// 6. The value of a credential name: a name that ends in secret, token, password, passwd, pwd,
//    api_key, access_key, private_key or credential(s), in any letter case and with any prefix,
//    assigned with =, :, ==, === or => in .env, shell, YAML, JSON or code. Quoted values of any
//    length, bare values to the next space or statement, next-line values, YAML key lines to the
//    end of the line, and the rest of the line after a compact ==/===/=>. A value that only points
//    at a secret ($VAR, ${VAR}, process.env.X, a call in code, a type, a placeholder) stays.
// 7. Unnamed random runs: 32 or more key characters that mix upper case, lower case and digits
//    with high entropy.
// 8. The configured HydraDB API key, wherever it appears.
// Other formats are out of scope here and tracked in OSS-102.

// Names whose value is a credential when they are assigned in .env files, shell, YAML, JSON or
// code: AWS_SECRET_ACCESS_KEY=..., "db_password": "...", MY_SERVICE_TOKEN: ... The credential
// word ends the name, so `tokenizer = ...` and `password_policy: ...` are not matched. The name
// length is bounded so a long run of name characters cannot make the scan quadratic.
// The words match in any letter case; the regexes have no `i` flag, so the separator can tell an
// UPPER_CASE name from one with lower-case letters.
const anyCase = (pattern) => pattern.replace(/[a-z]/g, (letter) => `[${letter.toUpperCase()}${letter}]`);
const CREDENTIAL_SUFFIX = "(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)";
const CREDENTIAL_NAME = `[A-Za-z0-9_.-]{0,64}${anyCase(CREDENTIAL_SUFFIX)}`;
const credentialSuffix = new RegExp(`${CREDENTIAL_SUFFIX}$`, "i");

export function hasCredentialSuffix(name) {
  return credentialSuffix.test(name);
}

// An assigned value: a whole quoted string of any length (spaces and punctuation included), or a
// bare word up to the next space or quote. A bare word keeps all its punctuation, but it ends
// where the next assignment (`name=`, `name:`) or shell command starts right after a statement
// separator (`;`, `,`, `{`, `(`, `&&`, `||`, or a single `&` / `|` before `name="..."`), or at
// an earlier redaction marker, so
// `token=$X;password="..."` and `{token:process.env.T});f({password:"..."})` leave the next
// credential to its own match, while `ab!cd=efgh`, `abcd/efgh=` and `ab&cd=efgh` stay one value.
// A shell expansion `${NAME:-default}` is one unit. A bare word of any length counts; short
// words that are not secrets (`true`, `no`, `str`) are references below.
const QUOTED_VALUE = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;
const NEXT_STATEMENT = String.raw`\[REDACTED:|(?:(?<=[;,{(])|(?<=&&)|(?<=\|\|))(?:[A-Za-z_][\w.-]{0,64}[ \t]*[:=]|${anyCase("(?:export|unset|set|then|fi|do|done|echo|cd)")}(?=[ \t]|$))|(?<=[&|])[A-Za-z_][\w.-]{0,64}[ \t]*=[ \t]*["']`;
const BARE_UNIT = String.raw`(?:\$\{[^}\s"']{0,128}\}|(?!${NEXT_STATEMENT})[^\s"'])`;
const BARE_VALUE = String.raw`${BARE_UNIT}+`;
// A line that starts with a YAML key: a quoted key (`"token": ...`) or a bare one- or multi-word
// key (`algorithm: bcrypt`, `public key format: pem`). A quoted value with `: ` inside is not a
// key (`"correct horse: battery"`), and a `#` starts a comment (`hunter2 # note: rotate`).
const YAML_KEY_LINE = String.raw`(?:"[^"\n]*"|'[^'\n]*'|[^\s"'#:][^\n:#"']*)[ \t]*:(?:[ \t]|$)`;
// What follows `name =` or `name:`: the value on the same line, a quoted value on the next line
// (JSON, code), or an indented bare value on the next line (YAML). A bare value on the next,
// unindented line belongs to another setting (`DB_PASSWORD=` then `DB_HOST=...`), and an indented
// line that starts with a YAML key (`password:` then `  algorithm: bcrypt`) is a nested setting.
// `name:` or `name=`. A `==`, `===` or `=>` right after a name is not a separator here; the
// compact `==` / `===` / `=>` rule at the end of SECRET_PATTERNS handles it.
const SEPARATOR = String.raw`(?:[ \t]*:|=(?![=>])|[ \t]+=(?![=>]))`;
// A quoted value takes a bare tail that starts with `=` and touches it (`"token"==rest` is one
// shell word), and a bare value that ends with `=` takes a quoted part that touches it
// (`password=="x"`); both stop where a bare value stops. A YAML key that starts its line
// (`password: correct, horse; battery`) takes all its words (quoted parts included), up to a
// ` #` comment, with any number of spaces after the `:` and any indentation before the key. The
// look-behind for the key sits right after the `:`; only the key and its padding are bounded, so
// one key reads its indentation once and a padded line cannot make the scan quadratic.
const YAML_KEY_BEFORE = String.raw`(?<=^[ \t]*(?:-[ \t]{1,8})?["']?[\w.-]{1,128}["']?[ \t]{0,16}:)`;
const MORE_WORDS = String.raw`(?:[ \t]+(?!#)(?:${QUOTED_VALUE}|${BARE_UNIT})+)*`;
const QUOTED_WORD = String.raw`(?:${QUOTED_VALUE})(?:=${BARE_UNIT}*)?`;
const BARE_WORD = String.raw`${BARE_VALUE}(?:(?<==)(?:${QUOTED_VALUE}))?`;
// A bare value that holds a credential name with a compact `==` / `===` / `=>` takes the rest of
// its line (`DB_PASSWORD=token==abc more words`), like the compact rule does.
const COMPACT_WORD = String.raw`[^\s"']{0,256}?(?<![\w.-])${CREDENTIAL_NAME}["']?(?:===|==|=>)[^\n]*`;
const ASSIGNED_VALUE = String.raw`(?:${YAML_KEY_BEFORE}[ \t]*((?:${BARE_UNIT})(?:${QUOTED_VALUE}|${BARE_UNIT})*${MORE_WORDS})|[ \t]*(${QUOTED_WORD}|${COMPACT_WORD}|${BARE_WORD})|[ \t]*\r?\n[ \t]*(?!${YAML_KEY_LINE})(${QUOTED_VALUE})|[ \t]*\r?\n[ \t]+(?!${YAML_KEY_LINE})(${BARE_VALUE}${MORE_WORDS}))`;

// Values that only show where a secret is or what it looks like stay readable, quoted or not:
// ${VAR}, $(cmd), <key>, {{ secret }}, %VAR%, your-api-key, xxxx, ***, ...
// A placeholder must be the whole value. A placeholder word (xxxx, ***, ...) is one word, and
// `your` takes only plain words after it (`your api key here`); a quote, `=` or `:` after the
// placeholder (`xxxx, password: "..."`, `xxxx"password=..."`) is more text, so the value is a
// literal. The words and the spaces between them use disjoint characters, so a rejected value
// is scanned in linear time.
const PLACEHOLDER_WORDS = String.raw`(?:your[-_ ][A-Za-z0-9_-]*(?: [A-Za-z0-9_-]+)*|(?:x{4}|\*{3}|\.{3})[^\s"'=:]*)$`;
// A shell expansion counts only with no default or a default that is itself a variable or an
// argument (`${TOKEN}`, `${1}`, `${!NAME}`, `${TOKEN:-}`, `${TOKEN:-$FALLBACK}`, `${TOKEN:-$1}`);
// `${TOKEN:-hunter2}` holds a literal.
// A shell default may be a variable, a braced argument or one unbraced digit (`$1`; bash reads
// `$123` as `$1` followed by the literal `23`).
const SHELL_EXPANSION = String.raw`\$\{!?(?:[A-Za-z_]\w*|\d+)(?::?[-=?+](?:\$(?:[A-Za-z_]\w*|\{(?:[A-Za-z_]\w*|\d+)\}|\d))?)?\}`;
const NAMED_EXPANSION = String.raw`\$\{[A-Za-z_]\w*(?::?[-=?+](?:\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}))?)?\}`;
// A placeholder that holds `=` or `:` (`$(printf password=...)`, `<password: ...>`) can hide a
// literal assignment, so it counts only when it is a whole shell expansion (`${TOKEN:-}`) or a
// whole redaction marker.
const ASSIGNING_PLACEHOLDER = new RegExp(String.raw`^(?:${SHELL_EXPANSION}|\[REDACTED:[a-z-]+\])$`);
const isPlaceholder = (inner, pattern) => pattern.test(inner) && (!/[=:]/.test(inner) || ASSIGNING_PLACEHOLDER.test(inner));
const PLACEHOLDER_VALUE = new RegExp(
  String.raw`^(?:$|\[REDACTED(?::[a-z-]+)?\]$|${SHELL_EXPANSION}$|\$\([^)]*\)$|<[^>]*>$|\{\{[^}]*\}\}$|%[A-Za-z_]\w*%$|${PLACEHOLDER_WORDS})`,
  "i"
);
// Inside quotes only plain placeholders count. A single-quoted `${...}` is literal text in a
// shell, and a JSON string is always literal; a double-quoted `${NAME}` is kept as a reference,
// but not `${1}` or `${!NAME}`, which are as likely to be a literal there.
const QUOTED_PLACEHOLDER = new RegExp(String.raw`^(?:$|\[REDACTED(?::[a-z-]+)?\]$|<[^>]*>$|\{\{[^}]*\}\}$|%[A-Za-z_]\w*%$|${PLACEHOLDER_WORDS})`, "i");
// A command substitution is not kept: its command can hold the literal (`"$(printf <literal>)"`),
// and in JSON the same text is a literal.
const DOUBLE_QUOTED_REFERENCE = new RegExp(String.raw`^${NAMED_EXPANSION}$`);
// Unquoted code that reads a secret from somewhere else stays too, when it is the whole value:
// $VAR, process.env.X, process.env['X'], os.environ[...], getenv(...), one function call
// `name(args)`, `await` / `new`, a type (`accessToken: string`, `password: str`), or a boolean.
// A lookup or call must be closed, or end right at its `[` / `(` (a quoted argument follows,
// which ends the bare value). Anything else, nested or chained calls included, is redacted: a
// literal can look like code, and a leaked literal is worse than a redacted expression. A quoted
// value is a literal, so these never apply to it.
// Type names in annotations (`password: str`, `accessToken: string`, `token: Optional[str]`).
const TYPE_NAME = String.raw`string|number|boolean|any|unknown|never|str|int|float|bool|bytes|Optional\[\w+\]`;
const CODE_REFERENCE = new RegExp(
  "^(?:" +
    [
      String.raw`\$[A-Za-z_]\w*`,
      String.raw`(?:process\.env|import\.meta\.env)(?:\.[A-Za-z_]\w*|\[[^\]]+\]|\[)`,
      String.raw`os\.environ(?:\[[^\]]+\]|\[|\.get\([^()]*\)|\.get\()`,
      String.raw`(?:os\.getenv|getenv|System\.getenv)\((?:[^()]*\))?`,
      String.raw`[A-Za-z_$][\w$.]*\((?:[^()]*\))?`,
      "await|new|yield|typeof",
      "true|false|yes|no|on|off|nil|undefined|null|None",
      // A lone opening bracket starts an object or list (`"credentials": {`).
      String.raw`[{[(]`
    ].join("|") +
    ")$"
);
// An unquoted UPPER_CASE name with an underscore (`password: DB_PASSWORD`) is a variable. The
// check is case-sensitive: `correct_horse_battery_staple` is a password.
const UPPER_CASE_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

/**
 * Whether an assigned value only points at a secret (and stays).
 * @param outside bracket counts of the text before the assignment on its line
 * @param annotation whether the separator was `:` (a type may follow), not `=`
 */
function isReference(value, outside = NO_BRACKETS, annotation = false) {
  const quoted = /^["']/.test(value);
  const inner = (quoted ? value.slice(1, -1) : value.slice(0, value.length - codeTail(value, outside).length)).trim();
  if (quoted) {
    if (isPlaceholder(inner, QUOTED_PLACEHOLDER)) return true;
    if (value[0] === '"' && DOUBLE_QUOTED_REFERENCE.test(inner)) return true;
    // A quoted word of 1 to 3 lowercase letters is a code literal (`const token = "if"`).
    return /^[a-z]{1,3}$/.test(inner);
  }
  // A multi-word value with another assignment in it (`xxxx, password="..."`) is never only a
  // placeholder or a reference.
  if (/\s/.test(inner) && /[=:]/.test(inner)) return false;
  if (isPlaceholder(inner, PLACEHOLDER_VALUE)) return true;
  // A YAML value (`password: f(x)` alone on its line) is text, not code, so a call is a literal.
  if (annotation === "yaml" && inner.includes("(")) return false;
  // Code around the value never takes all of it: a value that is only punctuation is a literal.
  if (inner === "") return false;
  if (annotation) {
    // After `name:`, a type is an annotation, also before closing brackets that opened on an
    // earlier line (a wrapped signature: `password: str):`). After `=`, it is a literal.
    if (new RegExp(`^(?:${TYPE_NAME})$`).test(inner)) return true;
    if (new RegExp(`^(?:${TYPE_NAME})[)\\]},;:]*$`).test(value)) return true;
  }
  return CODE_REFERENCE.test(inner) || UPPER_CASE_NAME.test(inner);
}

const OPENER = { ")": "(", "]": "[", "}": "{" };
const BRACKETS = "()[]{}";
const NO_BRACKETS = Object.freeze(bracketCounts(""));

function bracketCounts(text) {
  const counts = Object.fromEntries([...BRACKETS].map((ch) => [ch, 0]));
  for (const ch of text) if (ch in counts) counts[ch]++;
  return counts;
}

/**
 * The end of a bare value that belongs to the code around it: closing brackets the value never
 * opened and that the text before the assignment on its line did open, with the separators after
 * them (`str):` in `def f(password: str):`, `string};` in `type A = {token:string};`), or else one
 * trailing separator (`$PW,`, `${T};`, `Optional[str],`, `$(cmd)&&`). Linear in the value.
 * @param outside bracket counts of the text before the assignment on its line
 */
function codeTail(value, outside = NO_BRACKETS) {
  const separator = /[^,;&|](?:[,;]|&&|\|\|)$/.exec(value) ? /(?:[,;]|&&|\|\|)$/.exec(value)[0] : "";
  const candidate = /[)\]}][)\]},;:&|]*$/.exec(value)?.[0] ?? "";
  if (candidate && candidate.length < value.length) {
    const head = bracketCounts(value.slice(0, value.length - candidate.length));
    const tail = bracketCounts(candidate);
    // Walk the tail from its start: one character moves from the tail to the head at each step.
    for (let start = 0; start < candidate.length; start++) {
      if (start > 0) {
        const moved = candidate[start - 1];
        if (moved in head) {
          head[moved]++;
          tail[moved]--;
        }
      }
      if (!")]}".includes(candidate[start])) continue;
      const ok = Object.entries(OPENER).every(
        // Every closer in the tail closes nothing inside the value, and something before it.
        ([closer, opener]) => !tail[closer] || (head[opener] <= head[closer] && tail[closer] <= outside[opener] - outside[closer])
      );
      if (ok) return candidate.slice(start);
    }
  }
  return separator;
}

// Bracket counts of the text before each match on its line, kept while a pattern walks one text
// from start to end, so many assignments on one long line cost one pass over it, not one each.
let lineScan = { text: null, offset: 0, counts: bracketCounts("") };

function bracketsBefore(offset, text) {
  if (typeof text !== "string") return NO_BRACKETS;
  if (lineScan.text !== text || offset < lineScan.offset) {
    const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
    lineScan = { text, offset: lineStart, counts: bracketCounts("") };
  }
  const counts = lineScan.counts;
  for (let i = lineScan.offset; i < offset; i++) {
    const ch = text[i];
    if (ch === "\n") for (const key of BRACKETS) counts[key] = 0;
    else if (ch in counts) counts[ch]++;
  }
  lineScan.offset = offset;
  return { ...counts };
}

// A lookup that can start a value followed by more code: $VAR, process.env.X, os.environ[...],
// getenv(...), one closed call. Words that are only references on their own (true, str, an
// UPPER_CASE name) never start a split, so `true;hunter2pass` stays one literal.
const LEADING_LOOKUP = new RegExp(
  "^(?:" +
    [
      String.raw`\$[A-Za-z_]\w*`,
      String.raw`(?:process\.env|import\.meta\.env)(?:\.[A-Za-z_]\w*|\[[^\]]+\])`,
      String.raw`os\.environ(?:\[[^\]]+\]|\.get\([^()]*\))`,
      String.raw`(?:os\.getenv|getenv|System\.getenv)\([^()]*\)`,
      String.raw`[A-Za-z_$][\w$.]*\([^()]*\)`
    ].join("|") +
    ")$"
);
// What may follow such a lookup, up to the end of the value: closing brackets and separators,
// then nothing, a statement keyword (optionally with `;`), or the name and opening bracket of the
// next call (`process.env.T});connect({`, `process.env.T;return;`, `...};if`). Anything more,
// a whole call with arguments included, could be the rest of a literal (`$X;f(<literal>)`), so
// the whole value is redacted then.
const CODE_AFTER_LOOKUP =
  /^[)}\];,]+(?:(?:return|break|continue|throw|yield|await|const|let|var|else|if);?|[A-Za-z_$][\w$.]*[({[]+|[({[]+)?$/;

/**
 * The longest start of `value` that is a lookup followed by code, or null. Only the first 200
 * characters are tried, since a lookup is short.
 */
function referencePrefix(value) {
  for (let end = Math.min(value.length - 1, 200); end > 0; end--) {
    if (!")}];,".includes(value[end])) continue;
    const head = value.slice(0, end);
    if (LEADING_LOOKUP.test(head) && CODE_AFTER_LOOKUP.test(value.slice(end))) return head;
  }
  return null;
}

/**
 * Replace an assigned value: keep a reference, keep a reference at the start and redact what
 * follows it on its own, or replace the whole value with the marker.
 */
function replaceAssigned(value, marker, outside = NO_BRACKETS, annotation = false) {
  if (isReference(value, outside, annotation)) return value;
  const quote = /^["']/.test(value) ? value[0] : "";
  if (!quote) {
    const head = referencePrefix(value);
    if (head) return head + redactSecrets(value.slice(head.length));
  }
  // Closing parentheses at the end that the value never opened belong to the code around it
  // (`connect(password=x)`); they stay after the marker.
  return `${quote}${marker}${quote}${quote ? "" : codeTail(value, outside)}`;
}

/**
 * How the separator reads: false after `=`, true after `:` (an annotation or a key), or "yaml"
 * for a YAML-style `name: value` that is alone on its line (after indentation or `- `, followed
 * only by spaces, a `#` comment or the line end).
 */
function valueKind(match, lead, offset, text) {
  if (!isAnnotation(lead, offset, text)) return false;
  if (!/:\s*$/.test(lead) || typeof text !== "string") return true;
  const end = offset + match.length;
  const alone = /^[ \t]*(?:-[ \t]+)?["']?$/.test(lineText(offset, text)) && /^[ \t]*(?:#|\r?\n|$)/.test(text.slice(end, end + 200));
  return alone ? "yaml" : true;
}

/** Whether the text before a value ends with `:` (an annotation or a key), not `=`. */
function isAnnotation(lead, offset, text) {
  if (/:\s*$/.test(lead)) return true;
  // `type Token = string;` or `type Token=string;` (at the start of its line or after `{` / `;`,
  // as in `namespace Auth { type Token = string; }`) defines a TypeScript type alias. With
  // `export` the spaces around `=` are required: `export type DB_PASSWORD=string` in a shell is
  // a value.
  const before = lineText(offset, text);
  if (/(?:^|[{;])[ \t]*type[ \t]+$/.test(before)) return true;
  return /[ \t]=[ \t]*$/.test(lead) && /^[ \t]*export[ \t]+type[ \t]+$/.test(before);
}

/** The text before `offset` on its line, at most 200 characters (cut first, then searched). */
function lineText(offset, text) {
  if (typeof text !== "string") return "";
  const slice = text.slice(Math.max(0, offset - 200), offset);
  return slice.slice(slice.lastIndexOf("\n") + 1);
}

/** The assigned value from the ASSIGNED_VALUE groups, with the text between the separator and it. */
function assigned(match, groups) {
  const value = groups.find((group) => group !== undefined);
  return { value, lead: match.slice(0, match.lastIndexOf(value)) };
}

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

export function redactPrivateKeyBlocks(text, isComplete) {
  return text.replace(PRIVATE_KEY_BLOCK, (match, offset) => isComplete(offset, offset + match.length) ? "[REDACTED:private-key]" : match);
}

export function redactPartialPrivateKey(text) {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(\n*)$/, "[REDACTED:private-key]$1")
    .replace(/^(?:[A-Za-z0-9+/=]+\n)+-----END [A-Z ]*PRIVATE KEY-----/gm, "[REDACTED:private-key]");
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
    regex: PRIVATE_KEY_BLOCK
  },
  {
    label: "jwt",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._-]{10,}\.[A-Za-z0-9._-]{10,}\b/g
  },
  {
    label: "bearer",
    regex: /(\bauthorization\b["']?[ \t]*[:=][ \t]*["']?bearer[ \t]+)[A-Za-z0-9._~+/-]+=*/gi,
    keep: 1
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
    label: "secret-value",
    regex: new RegExp(String.raw`(\*\*|__)${CREDENTIAL_NAME}(?::\1|\1:)[ \t]*(?:${QUOTED_VALUE}|${BARE_VALUE})`, "gm")
  },
  {
    label: "generic-secret",
    regex: new RegExp(String.raw`\b${anyCase("(?:api[_-]?key|secret|password|token)")}\b${SEPARATOR}${ASSIGNED_VALUE}`, "gm"),
    replace: (match, ...groups) => {
      const { value, lead } = assigned(match, groups.slice(0, 4));
      const outside = /^["']/.test(value) ? NO_BRACKETS : bracketsBefore(groups[4], groups[5]);
      if (isReference(value, outside, valueKind(match, lead, groups[4], groups[5]))) return match;
      const head = /^["']/.test(value) ? null : referencePrefix(value);
      if (head) return `${lead}${head}${redactSecrets(value.slice(head.length))}`;
      // A redacted value takes its name with it, as this rule always did.
      return `[REDACTED:generic-secret]${/^["']/.test(value) ? "" : codeTail(value, outside)}`;
    }
  },
  {
    label: "secret-value",
    regex: new RegExp(String.raw`\b${CREDENTIAL_NAME}["']?${SEPARATOR}${ASSIGNED_VALUE}`, "gm"),
    replace: (match, ...groups) => {
      const { value, lead } = assigned(match, groups.slice(0, 4));
      const outside = /^["']/.test(value) ? NO_BRACKETS : bracketsBefore(groups[4], groups[5]);
      return `${lead}${replaceAssigned(value, "[REDACTED:secret-value]", outside, valueKind(match, lead, groups[4], groups[5]))}`;
    }
  },
  {
    // `name==x`, `name===x` or `name=>x` right after a credential name: a dotenv value that starts
    // with `=` or `>` (`DB_PASSWORD==x`), or a compact comparison or arrow. The text cannot tell
    // them apart, so the rest of the line is redacted (fail closed), unless the other side is a
    // whole `undefined`, `null`, `true` or `false` (a space, `)`, `]`, `;`, `,`, `&`, `|` or the
    // line end follows it; `==true-x` is a value), or an arrow body that reads a member of the
    // same name (`token=>token.id`). One pass, no rescan: the match ends at the line end. It runs
    // after the assignment rules, so a quoted value that holds `token==` is already redacted.
    label: "secret-value",
    regex: new RegExp(String.raw`(\b(${CREDENTIAL_NAME})["']?(?:===|==(?!=)|=>))(?!(?:undefined|null|true|false)(?:[ \t)\];,&|\r\n]|$)|(?<==>)\2[.[])[^\n]+`, "g"),
    keep: 1
  }
];

// A run of 32 or more key characters that mixes upper case, lower case and digits and has high
// entropy is treated as a credential even with no name next to it; this fails closed, so a long
// mixed identifier with digits can be redacted too. Git hashes and UUIDs (no upper case) stay,
// and integrity digests (sha512-...) are skipped whole. A run with `/` (Base64 or a path) is
// judged whole first, where "random" also needs frequent switches between upper case, lower case
// and digits (keys switch at about every other character, paths only at word boundaries, as in
// GraphQLv2/HTTPClientFactory); its segments of 32 or more characters are then judged on their
// own, so a key inside a path is still found.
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

function looksRandom(token, { switches = false } = {}) {
  // Subresource-integrity and similar digests ("sha256-...") are not credentials.
  if (/^sha(?:1|256|384|512)-/i.test(token)) return false;
  if (!/[A-Z]/.test(token) || !/[a-z]/.test(token) || !/[0-9]/.test(token)) return false;
  if (shannonEntropy(token) < MIN_TOKEN_ENTROPY) return false;
  return !switches || classSwitchRate(token) >= MIN_CLASS_SWITCH_RATE;
}

// Literal credentials registered at construction and stripped by exact match,
// covering a key or token the server echoes whose shape fits no pattern above.
const registeredSecrets = new Set();

export function registerSecret(value) {
  if (typeof value === "string" && value.trim().length > 0) {
    registeredSecrets.add(value.trim());
  }
}

export function extractVisibleText(value) {
  if (typeof value === "string") {
    return value.trim();
  }

  if (Array.isArray(value)) {
    return value.map((entry) => extractVisibleText(entry)).filter(Boolean).join("\n\n").trim();
  }

  if (value && typeof value === "object") {
    if (typeof value.text === "string" && (!value.type || value.type === "text")) {
      return value.text.trim();
    }
    if (Array.isArray(value.content)) {
      return extractVisibleText(value.content);
    }
    if (typeof value.content === "string") {
      return value.content.trim();
    }
    if (Array.isArray(value.parts)) {
      return extractVisibleText(value.parts);
    }
    if (value.message) {
      return extractVisibleText(value.message);
    }
    return "";
  }

  return "";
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
    if (looksRandom(slashed, { switches: true })) return "[REDACTED:high-entropy]";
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
