// Splits a shell command line into the simple commands it would run, so each one can be checked
// against the policy (design §9, permissions.md layer B). Shell code inside the line (`bash -c`, `eval`,
// `$(…)`, `find -exec`, `xargs`) is split too. Code in another language (`python3 -c`, `node -e`) isn't
// read: inline code never asks (decisions of 2026-11-15), like the same code run from a file; the sandbox
// still applies to it. Shell code KrewBot can't see (`source file`, a download piped into `sh`) and a line
// nested too deeply to follow are reported in `opaque`, and ask.

export interface ParsedCommand {
  /** Normalised simple commands: words unquoted and joined by single spaces. */
  commands: string[];
  /** Reasons the command line runs shell code that can't be seen (`source`, `| sh`, nested too deeply): the guard asks. */
  opaque: string[];
  /** The files `source FILE` / `. FILE` runs, as written, when the name is literal (no variable or pattern): the only
   * unreadable code that can have an Always, for that one file. A name that isn't literal is in `opaque` only. */
  sourced?: string[];
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const PREFIX_WORDS = new Set(["command", "exec", "nohup", "time", "nice", "builtin", "caffeinate", "timeout", "arch"]);
/** A wrapper's options that take a value as the next word (`exec -a name`, `nice -n 5`, `timeout -s KILL`). */
const PREFIX_VALUE_OPTIONS: Record<string, Set<string>> = {
  exec: new Set(["-a"]),
  nice: new Set(["-n"]),
  caffeinate: new Set(["-t", "-w"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
};

export function parseShell(input: string, depth = 0): ParsedCommand {
  const out: ParsedCommand = { commands: [], opaque: [] };
  if (depth > 4) {
    out.opaque.push("nested too deeply");
    return out;
  }
  const { segments, substitutions, pipedIntoShell } = split(input);
  if (pipedIntoShell) out.opaque.push("piped into a shell");
  for (const sub of substitutions) merge(out, parseShell(sub, depth + 1));
  for (const seg of segments) {
    const words = stripPrefixes(seg);
    if (words.length === 0) continue;
    out.commands.push(words.join(" "));
    const cmd = basename(words[0]!);
    // A command named by a variable (`$X …`, so `eval $X` too) can't be seen: it asks.
    if (cmd.startsWith("$") || cmd.startsWith("`")) out.opaque.push("a command in a variable");
    // A here-string fed to a shell or `source` (`sh <<< 'cmd'`): its word is code.
    const here = words.findIndex((w) => w.startsWith("<<<"));
    if (here >= 0 && readsCodeFromStdin(words.slice(0, here))) {
      const code = words[here]!.slice(3) || words[here + 1];
      if (code) merge(out, parseShell(code, depth + 1));
    }
    if (SHELLS.has(cmd)) {
      const i = shellCodeAt(words);
      if (i >= 0 && words[i + 1] !== undefined) merge(out, parseShell(words[i + 1]!, depth + 1));
      else if (i >= 0) out.opaque.push(`${cmd} -c with no command`);
    } else if (cmd === "source" || cmd === ".") {
      out.opaque.push(cmd);
      const file = words[1];
      // Literal: no variable, pattern or substitution, not another user's ~, not a device or process file (`/dev/stdin`).
      if (file && !/[$`*?[\]{}<>()]/.test(file) && !/^-|^~[^/]|^\/(dev|proc)\//.test(file) && file !== "~") (out.sourced ??= []).push(file);
    } else if (cmd === "eval" && words.length > 1) {
      merge(out, parseShell(words.slice(1).join(" "), depth + 1));
    } else if (cmd === "env" && envSplit(words) !== undefined) {
      merge(out, parseShell(envSplit(words)!, depth + 1));
    } else if (cmd === "xargs" || cmd === "env" || cmd === "sudo" || cmd === "doas") {
      // The rest of the line is itself a command: check it too.
      // Skip options (and env's that take a value), VAR=value and placeholder words to find the command being run.
      const rest = cmd === "env" ? withoutValueOptions(words.slice(1), ENV_VALUE_OPTIONS) : words.slice(1);
      const firstCmd = rest.findIndex((w) => !w.startsWith("-") && !/^\w+=/.test(w) && w !== "{}" && !/^\d+$/.test(w));
      if (firstCmd >= 0) merge(out, parseShell(quoteWords(rest.slice(firstCmd)), depth + 1));
    } else if (cmd === "find") {
      const ex = words.findIndex((w) => w === "-exec" || w === "-execdir" || w === "-ok");
      if (ex >= 0) merge(out, parseShell(quoteWords(words.slice(ex + 1).filter((w) => w !== ";" && w !== "{}" && w !== "+")), depth + 1));
    }
  }
  return out;
}

/**
 * Where a shell's inline code is: the word after `-c`, or after an option cluster with c in it (`-lc`, `-ec`, `-xc`);
 * -1 when the shell runs a script file or nothing. Options before it (`-o name`, `-l`) are skipped.
 */
function shellCodeAt(words: string[]): number {
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--" || !/^[-+]/.test(w)) return -1;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w)) return i;
    if (/^[-+][A-Za-z]*[oO]$/.test(w) || w === "--rcfile" || w === "--init-file") i++;
  }
  return -1;
}

/** env's options that take a value as the next word (`env -u NAME cmd`). */
const ENV_VALUE_OPTIONS = new Set(["-u", "--unset", "-C", "--chdir", "-P"]);

/** The words without the given options and their values. */
function withoutValueOptions(words: string[], options: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    if (options.has(words[i]!)) i++;
    else out.push(words[i]!);
  }
  return out;
}

/** `env -S "cmd args" more…`: the command line env splits and runs; undefined without -S. */
function envSplit(words: string[]): string | undefined {
  const i = words.findIndex((w) => w === "-S" || w === "--split-string");
  if (i < 0 || words[i + 1] === undefined) return undefined;
  return [words[i + 1]!, quoteWords(words.slice(i + 2))].filter(Boolean).join(" ");
}

function merge(into: ParsedCommand, from: ParsedCommand) {
  into.commands.push(...from.commands);
  into.opaque.push(...from.opaque);
  if (from.sourced) (into.sourced ??= []).push(...from.sourced);
}

function basename(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

function quoteWords(words: string[]): string {
  return words.map((w) => `'${w.replace(/'/g, `'\\''`)}'`).join(" ");
}

/** Drop leading `VAR=value` assignments and wrapper words like `nohup`, plus subshell/group openers. */
function stripPrefixes(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (PREFIX_WORDS.has(w)) {
      // The wrapper's own options (and their values), and timeout's duration, aren't the command it runs.
      i++;
      while (i < words.length && words[i]!.startsWith("-") && words[i] !== "--") i += PREFIX_VALUE_OPTIONS[w]?.has(words[i]!) ? 2 : 1;
      if (words[i] === "--") i++;
      if (w === "timeout" && i < words.length) i++;
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w === "(" || w === "{" || w === "!") i++;
    else break;
  }
  return words.slice(i).filter((w) => w !== ")" && w !== "}");
}

/**
 * Tokenise into simple commands. Handles quotes, escapes, `;` `&&` `||` `|` `&` newlines, `$(…)`,
 * backticks and `<(…)`. Redirections are kept as words (`>file`), which is what policy patterns expect.
 * A heredoc's body (`<<X`, `<<-X`, `<<'X'`, `<<"X"`) is data, never commands: it's skipped from the newline after
 * its line to the delimiter. Only an unquoted body's `$(…)` and backticks run, so those are still checked.
 * A here-string (`<<<word`) is one word, like any other argument. Except where a shell or `source` reads its code from
 * standard input (`bash <<EOF`, `sh -s <<< 'cmd'`): there the body or the word is code, and checked as commands.
 */
function split(input: string): { segments: string[][]; substitutions: string[]; pipedIntoShell: boolean } {
  const segments: string[][] = [];
  const substitutions: string[] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let pipedIntoShell = false;
  let afterPipe = false;
  /** Heredocs started on the current line: their bodies follow its newline, in order. */
  let heredocs: { delimiter: string; tabs: boolean; quoted: boolean; owner: string[] }[] = [];

  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endSegment = (pipe = false) => {
    endWord();
    if (words.length) {
      const run = stripPrefixes(words);
      if (afterPipe && SHELLS.has(basename(run[0] ?? "")) && shellCodeAt(run) < 0) pipedIntoShell = true;
      segments.push(words);
    }
    words = [];
    afterPipe = pipe;
  };

  let i = 0;
  const n = input.length;
  while (i < n) {
    const c = input[i]!;
    if (c === "\\" && i + 1 < n) {
      if (input[i + 1] !== "\n") {
        word += input[i + 1];
        inWord = true;
      }
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = input.indexOf("'", i + 1);
      const stop = end < 0 ? n : end;
      word += input.slice(i + 1, stop);
      inWord = true;
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      i++;
      inWord = true;
      while (i < n && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < n && '"\\$`'.includes(input[i + 1]!)) {
          word += input[i + 1];
          i += 2;
        } else if (input[i] === "$" && input[i + 1] === "(") {
          const [inner, next] = balanced(input, i + 2);
          substitutions.push(inner);
          word += "$(…)";
          i = next;
        } else if (input[i] === "`") {
          const end = input.indexOf("`", i + 1);
          substitutions.push(input.slice(i + 1, end < 0 ? n : end));
          word += "`…`";
          i = end < 0 ? n : end + 1;
        } else {
          word += input[i];
          i++;
        }
      }
      i++;
      continue;
    }
    if (c === "<" && input[i + 1] === "<" && input[i + 2] === "<") {
      word += "<<<";
      inWord = true;
      i += 3;
      continue;
    }
    if (c === "<" && input[i + 1] === "<") {
      endWord();
      i += 2;
      const tabs = input[i] === "-";
      if (tabs) i++;
      while (input[i] === " " || input[i] === "\t") i++;
      let delimiter = "";
      let quoted = false;
      while (i < n && !" \t\n;&|<>()".includes(input[i]!)) {
        const q = input[i]!;
        if (q === "'" || q === '"') {
          const end = input.indexOf(q, i + 1);
          const stop = end < 0 ? n : end;
          delimiter += input.slice(i + 1, stop);
          quoted = true;
          i = stop + 1;
        } else if (q === "\\" && i + 1 < n) {
          delimiter += input[i + 1];
          quoted = true;
          i += 2;
        } else {
          delimiter += q;
          i++;
        }
      }
      words.push(`<<${tabs ? "-" : ""}${delimiter}`);
      if (delimiter) heredocs.push({ delimiter, tabs, quoted, owner: words });
      continue;
    }
    if ((c === "$" || c === "<" || c === ">") && input[i + 1] === "(") {
      const [inner, next] = balanced(input, i + 2);
      substitutions.push(inner);
      word += "$(…)";
      inWord = true;
      i = next;
      continue;
    }
    if (c === "`") {
      const end = input.indexOf("`", i + 1);
      substitutions.push(input.slice(i + 1, end < 0 ? n : end));
      word += "`…`";
      inWord = true;
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c === "#" && !inWord) {
      const end = input.indexOf("\n", i);
      i = end < 0 ? n : end;
      continue;
    }
    if (c === ";" || c === "\n") {
      endSegment();
      i++;
      if (c === "\n" && heredocs.length) {
        for (const h of heredocs) {
          let body = "";
          while (i < n) {
            const end = input.indexOf("\n", i);
            const line = input.slice(i, end < 0 ? n : end);
            i = end < 0 ? n : end + 1;
            if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.delimiter) break;
            body += line + "\n";
          }
          // Fed to a shell or `source` (`bash <<EOF`, `. /dev/stdin <<EOF`), the body is the code it runs: all of it is checked.
          if (readsCodeFromStdin(h.owner)) substitutions.push(body);
          else if (!h.quoted) substitutions.push(...bodySubstitutions(body));
        }
        heredocs = [];
      }
      continue;
    }
    if (c === "&") {
      if (input[i + 1] === "&") {
        endSegment();
        i += 2;
      } else if (input[i - 1] === ">" || input[i + 1] === ">") {
        word += c; // redirections like 2>&1, &>file
        inWord = true;
        i++;
      } else {
        endSegment();
        i++;
      }
      continue;
    }
    if (c === "|") {
      if (input[i + 1] === "|") {
        endSegment();
        i += 2;
      } else {
        endSegment(true);
        i++;
      }
      continue;
    }
    if (c === "(" && !inWord) {
      // Subshell: parse the contents as their own commands.
      const [inner, next] = balanced(input, i + 1);
      endSegment();
      for (const s of split(inner).segments) segments.push(s);
      substitutions.push(...split(inner).substitutions);
      i = next;
      continue;
    }
    if (c === " " || c === "\t") {
      endWord();
      i++;
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  endSegment();
  return { segments, substitutions, pipedIntoShell };
}

/** A shell with no inline code or script file named (`bash`, `sh -s`), or `source`/`.`: it runs what its standard input gives it. */
function readsCodeFromStdin(words: string[]): boolean {
  const run = stripPrefixes(words.filter((w) => !w.startsWith("<<")));
  const cmd = basename(run[0] ?? "");
  if (cmd === "source" || cmd === ".") return true;
  if (!SHELLS.has(cmd) || shellCodeAt(run) >= 0) return false;
  // Options only (`-s`, `-x`, `-o name`): no script file, so the code comes from standard input.
  for (let i = 1; i < run.length; i++) {
    const w = run[i]!;
    if (w === "--") return i + 1 >= run.length || run[i + 1]!.startsWith("<") || run[i + 1]!.startsWith(">");
    if (/^[<>]|^\d*[<>]/.test(w)) continue;
    if (!/^[-+]/.test(w)) return false;
    if (/^-[A-Za-z]*s[A-Za-z]*$/.test(w)) return true; // -s: standard input, whatever follows
    if (/^[-+][A-Za-z]*[oO]$/.test(w) || w === "--rcfile" || w === "--init-file") i++;
  }
  return true;
}

/** The command substitutions an unquoted heredoc body runs (`$(…)`, backticks); the rest of it is text. */
function bodySubstitutions(body: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\") i++;
    else if (body[i] === "$" && body[i + 1] === "(") {
      const [inner, next] = balanced(body, i + 2);
      out.push(inner);
      i = next - 1;
    } else if (body[i] === "`") {
      const end = body.indexOf("`", i + 1);
      out.push(body.slice(i + 1, end < 0 ? body.length : end));
      i = end < 0 ? body.length : end;
    }
  }
  return out;
}

/** Read up to the matching `)` starting after an opening `(`. Returns [contents, index after `)`]. */
function balanced(s: string, start: number): [string, number] {
  let depth = 1;
  let i = start;
  let quote: string | null = null;
  while (i < s.length) {
    const c = s[i]!;
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return [s.slice(start, i), i + 1];
    i++;
  }
  return [s.slice(start), s.length];
}
