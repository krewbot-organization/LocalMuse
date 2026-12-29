// What a Cua result may show the model of a field's contents (Computer use on the person's own Mac). A browser or
// password manager can fill a saved login into a page the agent is driving; the agent must never see it. Cua's text
// doesn't mark a password field (the secure subrole and the input's type stay in its structured data, which isn't
// passed on), so values are hidden by default: every single-line text field's value, every value labelled as a
// secret (on its row, beside it or around it), and every value or typed text in JSON the driver echoes. Page text,
// documents in a text area and buttons stay. While a sign-in is on screen, page code, scripts, filtered reads and
// checks on a field's value are refused. Screenshots aren't masked: what the page shows (a field switched to "show
// password") is visible in them.

export const HIDDEN = "‹hidden›";

/** Labels of values that are hidden, whatever their role (a bare "code" too: a postcode is hidden as well). */
const SECRET =
  /pass\s*(?:word|code|phrase)|\bpwd\b|\bpin\b|one[- ]time|verification|security code|\b(?:otp|2fa|mfa|totp)\b|\bcode\b|recovery|token|secret|passwort|kennwort|kenncode|bestätigungscode|sicherheitscode|einmal|parola d'ordine|codice|mot de passe|contraseña|senha|wachtwoord|lösenord|adgangskode|hasło|пароль/i;
/** Labels that mean a sign-in is on screen (not a bare "code", which may be a postcode). */
const SIGN_IN =
  /pass\s*(?:word|code|phrase)|\bpwd\b|\bpin\b|one[- ]time|verification code|security code|\b(?:otp|2fa|mfa|totp)\b|passwort|kennwort|kenncode|bestätigungscode|sicherheitscode|einmalcode|parola d'ordine|mot de passe|contraseña|senha|wachtwoord|lösenord|adgangskode|hasło|пароль/i;
/** Single-line text-entry roles, desktop (accessibility) and web (Chrome's roles in a page outline). */
const FIELD = /^(?:AX(?:Secure)?TextField|AXComboBox|AXSearchField|textbox|searchbox|combobox|spinbutton)$/;
/** Roles that only name things: a "Password reset" heading or link isn't a sign-in. */
const NAMES_ONLY = /^(?:AXHeading|heading|AXLink|link|AXButton|button|AXMenuItem|menuitem)$/;
const STATIC = /^(?:AXStaticText|StaticText)$/;
/** Texts that mention a password without labelling a field. */
const NOT_A_LABEL = /forgot|reset|change|passkey|passwords\b|\?/i;
/** A browser's own address field (Chrome, Safari, Edge, Brave): its address shown, without query or fragment. */
const ADDRESS_LABEL = /address and search bar|address bar|smart search field|adress- und suchleiste|adressleiste|barra degli indirizzi/i;
const ADDRESS = /^(?:https?:\/\/)?[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?::\d+)?(?:\/[^\s?#]*)?(?:[?#]\S*)?$/i;

/** True when a label means a sign-in is on screen ("Password", "Einmalcode", "PIN"). */
export const meansSignIn = (label: string) => SIGN_IN.test(label);

/** A row of Cua's outline: indent, "- " or "- [N] ", role, rest. */
const ROW = /^(\s*)(-\s(?:\[\d+\]\s)?)(AX\w+|[A-Za-z]+)(.*)$/;
/**
 * A desktop row's ending after its value's closing quote: an optional " (description)", then an optional metadata
 * block exactly as Cua writes it (id=, help="…", enabled=false, actions=[…], custom_actions=[…], joined by spaces).
 */
// Nothing in them is escaped: a description may hold parentheses or quotes, help text quotes, an id spaces.
const ATTR = String.raw`(?:id=[^\n]*?|help="[^\n]*?"|enabled=false|actions=\[[a-z0-9_,]*\]|custom_actions=\[[^\n]*?\])`;
const END = new RegExp(String.raw`"( \((?:[^()\n]|\([^()\n]*\))*\))?( \[${ATTR}(?: ${ATTR})*\])?$`);
/** A line inside a value that looks like a field's row: the value swallowed it, so it's hidden whole. */
const SWALLOWED = /\n\s*-\s(?:\[\d+\]\s)?(?:AX\w+|[a-z]+)\b[^\n]*(?: = "|:\s)/;

interface Row {
  indent: number;
  head: string;
  role: string;
  desktop: boolean;
  /** What labels the row: title or name, and the description. */
  label: string;
  /** Before the value: the title (desktop) or name (page). */
  before: string;
  /** The value, possibly over several lines; undefined when the row shows none. */
  value?: string;
  /** After the value: description and metadata, or states. */
  tail: string;
}

/**
 * Reads the outline into rows. A desktop row's value runs from ` = "` to the first line that ends the way a row ends
 * (`"`, its description, its metadata): every line in between belongs to it, whatever it looks like.
 */
function parse(lines: string[]): Array<Row | string> {
  const out: Array<Row | string> = [];
  for (let i = 0; i < lines.length; i++) {
    const m = ROW.exec(lines[i]!);
    if (!m) {
      out.push(lines[i]!);
      continue;
    }
    const [, indent, prefix, role, rest] = m as unknown as [string, string, string, string, string];
    const head = indent + prefix + role;
    const cut = rest.indexOf(' = "');
    if (cut >= 0) {
      let body = rest.slice(cut + 4);
      let end = END.exec(body);
      for (let k = 0; !end && i + 1 < lines.length && k < 400; k++) {
        body += "\n" + lines[++i]!;
        end = END.exec(body);
      }
      const before = rest.slice(0, cut);
      const tail = end ? end[0].slice(1) : "";
      const value = end ? body.slice(0, end.index) : body;
      out.push({ indent: indent.length, head, role, desktop: true, before, value, tail, label: before + (end?.[1] ?? "") });
      continue;
    }
    // A desktop row without a value, or a page row: `- role "name": value [states]`.
    const web = /^((?:\s"(?:[^"\\]|\\.)*")?):\s(.*?)((?:\s\[[a-z]+=[^\]\n]*\])?)$/.exec(rest);
    if (web && !/^AX/.test(role)) {
      out.push({ indent: indent.length, head, role, desktop: false, before: web[1]!, value: web[2]!, tail: web[3]!, label: web[1]! });
    } else out.push({ indent: indent.length, head, role, desktop: /^AX/.test(role), before: rest, tail: "", label: rest });
  }
  return out;
}

const show = (r: Row, value?: string) =>
  value === undefined
    ? r.head + r.before + r.tail
    : r.desktop
      ? `${r.head}${r.before} = "${value}"${r.tail}`
      : `${r.head}${r.before}: ${value}${r.tail}`;

/** A Cua result's text with field values hidden, and whether a sign-in shows in it. */
export function maskSecrets(text: string): { text: string; signIn: boolean } {
  let signIn = false;
  let secretIndent = -1;
  let labelBefore = false;
  const out = parse(text.split("\n")).map((r) => {
    if (typeof r === "string") {
      labelBefore = false;
      // A field quoted inside other text (an error naming the field it acted on): its quoted strings hidden.
      return /AX\w*(?:Field|TextArea|ComboBox)/.test(r) ? r.replace(/"[^"\n]*"/g, `"${HIDDEN}"`) : r;
    }
    if (secretIndent >= 0 && r.indent <= secretIndent) secretIndent = -1;
    const field = FIELD.test(r.role);
    const secure = r.role === "AXSecureTextField";
    // A static text that is a label ("Password"), with the value on the row after it.
    // Not a link-like text ("Forgot password?") or a settings pane ("Passwords").
    const labelText = r.value !== undefined ? r.value : r.label;
    const isLabel = STATIC.test(r.role) && labelText.length < 40 && SIGN_IN.test(labelText) && !NOT_A_LABEL.test(labelText);
    if (secure || isLabel || (SIGN_IN.test(r.label) && !NAMES_ONLY.test(r.role) && !NOT_A_LABEL.test(r.label))) signIn = true;
    const secret = secure || SECRET.test(r.label) || labelBefore;
    labelBefore = isLabel;
    if (SECRET.test(r.label) && !field && !NAMES_ONLY.test(r.role) && secretIndent < 0) secretIndent = r.indent;
    const under = secretIndent >= 0 && r.indent > secretIndent;
    if (r.value !== undefined && SWALLOWED.test(r.value)) return show(r, HIDDEN);
    if (r.value === undefined || isLabel || (!secret && !under && !field)) return show(r, r.value);
    if (field && !secret && ADDRESS_LABEL.test(r.label) && ADDRESS.test(r.value)) return show(r, r.value.replace(/[?#].*$/s, ""));
    return show(r, HIDDEN);
  });
  // JSON the driver echoes (a readback after a click, typed text, a script's records), also escaped inside a string.
  const KEY = String.raw`(?:value|\w+_value|typed|entered)`;
  const joined = out
    .join("\n")
    .replace(new RegExp(String.raw`("${KEY}"\s*:\s*)(?:"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*)`, "g"), `$1"${HIDDEN}"`)
    .replace(new RegExp(String.raw`(\\"${KEY}\\"\s*:\s*)(?:\\"(?:[^\\]|\\(?!"))*\\"|-?\d[\d.eE+-]*)`, "g"), `$1\\"${HIDDEN}\\"`);
  if (
    /\\?"(?:type|autocomplete|input_type|subrole)\\?"\s*:\s*\\?"(?:password|current-password|new-password|one-time-code|AXSecureTextField)/i.test(
      text,
    )
  )
    signIn = true;
  return { text: joined, signIn };
}

/** Cua's scripts: they read the driver's structured records (every field's value), which no text mask reaches. */
export const SCRIPT_REFUSED = "Refused: scripts can read what's in fields, which you must never see. Call the tools one at a time instead.";
/** Page code (Cua's page tool runs JavaScript in the browser): refused while a sign-in is on screen. */
export const PAGE_CODE_REFUSED =
  "Refused: a sign-in is on screen, and page code could read what's in its fields. Use the window snapshots and clicks instead.";
export const VALUE_CHECK_REFUSED = "Refused: checking what a sign-in field holds would reveal it. Check that the page moved on instead.";
export const QUERY_REFUSED =
  "Refused: a filtered read while a sign-in is on screen could reveal what a field holds. Read the window without query.";

/**
 * Why a call is refused, if it is: scripts always; page code, a filtered read and checks on a field's value (run_steps'
 * and verify_state's value_… predicates) while a sign-in is on screen; value checks naming a sign-in field always.
 */
export function refusal(tool: string, input: unknown, signIn: boolean): string | undefined {
  if (tool === "run_script") return SCRIPT_REFUSED;
  const json = JSON.stringify(input ?? {});
  const page = tool === "page" || (tool === "run_steps" && /"(?:tool|name)"\s*:\s*"(?:page|run_script)"/.test(json));
  if (signIn && page) return PAGE_CODE_REFUSED;
  if (/"value_[a-z_]+"\s*:/.test(json) && (signIn || SIGN_IN.test(json))) return VALUE_CHECK_REFUSED;
  if (!signIn) return undefined;
  // Anything that answers "does the window contain this?": a query anywhere (a batch's observe or read step too), a
  // label check (a static text's label is its value), or a check for text in the tree.
  if (/"query"\s*:\s*"[^"]/.test(json)) return QUERY_REFUSED;
  if (
    /"label_[a-z_]+"\s*:|"(?:expect|observe|verify)"\s*:[^\]]*"text"\s*:/.test(json) ||
    (tool === "verify_state" && /"text"\s*:/.test(json))
  )
    return VALUE_CHECK_REFUSED;
  return undefined;
}

/** How long a sign-in seen on the Mac keeps those refused (in every chat and worker, across turns and restarts). */
export const SIGN_IN_HOLD_MS = 30 * 60_000;
