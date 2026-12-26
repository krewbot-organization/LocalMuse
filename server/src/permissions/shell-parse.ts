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
  /** Variables the line sets with `NAME=value` (`HOME=/x; . ~/y`): those words aren't in `commands`. */
  assigned?: string[];
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "mksh", "yash"]);
/** Words that open a compound command's part: the command follows them (`then git push`, `do rm x`). */
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until"]);
/**
 * Commands that take what a heredoc or here-string gives them as data, never as code: only for these is a body skipped.
 * Anything else (a shell, `source`, `xargs`, `exec`, `done` of a loop) may run it, so its body is checked as commands.
 */
const DATA_READERS = new Set(
  "cat tee grep egrep fgrep wc uniq head tail tr cut jq base64 md5sum sha1sum sha256sum shasum column fold nl rev od xxd iconv paste fmt".split(
    " ",
  ),
);
/**
 * Interpreters a heredoc gives their own code (`node - <<'JS'`, `python3 - <<'PY'`): the body is that language, run as
 * `node -e '…'` would be, not shell commands. Only what the shell itself expands in it (an unquoted body's `$(…)`) runs here.
 */
const INTERPRETERS = new Set("node nodejs python python3 perl ruby php".split(" "));
/** `NAME()` (or `NAME( )`) at a command's start, then `{`: a function's definition with a group for its body. */
const FUNCTION_HEAD = /(^|[;&|{}()\n]\s*|\bfunction\s+)([A-Za-z_][\w-]*)\(\s*\)(?=\s*\{\s)/g;
/**
 * Names a function may not take for its `()` to be ignored: what the line could mean as the command itself (a data
 * reader, an interpreter, a shell, a wrapper, a builtin or keyword, a common file command), so `cat(){ sh; }` still counts.
 */
const NOT_FUNCTION_NAMES = new Set(
  (
    "sh bash zsh dash ksh fish source eval exec xargs env sudo doas chmod chown command builtin nohup time nice timeout " +
    "caffeinate arch coproc cd echo printf read set unset export alias unalias trap test true false return exit local " +
    "declare typeset readonly shift wait kill type hash enable shopt let mapfile readarray pushd popd umask ulimit " +
    "cp mv rm ln mkdir touch install rsync ls find sed awk sort dd sleep date if then else elif fi do done while until " +
    "for case esac function select in"
  ).split(" "),
);
/** Programs that run the rest of their line (or a code option's value) as a command. */
const RUNS_REST = new Set(
  "setsid stdbuf ionice taskset chrt unbuffer xvfb-run flock runuser su sg chroot nsenter unshare script watch parallel busybox repeat jobs emulate".split(
    " ",
  ),
);
const PREFIX_WORDS = new Set([
  "command",
  "exec",
  "nohup",
  "time",
  "nice",
  "builtin",
  "caffeinate",
  "timeout",
  "arch",
  "noglob",
  "nocorrect",
  "-",
]);
/** A wrapper's options that take a value as the next word (`exec -a name`, `nice -n 5`, `timeout -s KILL`). */
const PREFIX_VALUE_OPTIONS: Record<string, Set<string>> = {
  exec: new Set(["-a"]),
  nice: new Set(["-n", "--adjustment"]),
  arch: new Set(["-arch"]),
  caffeinate: new Set(["-t", "-w"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
};

export function parseShell(input: string, depth = 0, lenient = false): ParsedCommand {
  const out: ParsedCommand = { commands: [], opaque: [] };
  if (depth > 4) {
    out.opaque.push("nested too deeply");
    return out;
  }
  // Inside `$(…)`, `bash -c` or `eval`, where the output or the code goes isn't followed: a heredoc there is code.
  const { segments, substitutions, lenient: piped, pipedIntoShell, unreadable } = split(input, depth > 0);
  if (pipedIntoShell) out.opaque.push("piped into a shell");
  if (unreadable) out.opaque.push("a command that can't be read");
  for (const sub of substitutions) merge(out, parseShell(sub, depth + 1));
  for (const body of piped) merge(out, parseShell(body, depth + 1, true));
  for (const seg of segments) {
    // zsh's `function a b { …; }` defines both names (`function cat x { sh; }` redefines cat): it can't be followed.
    const fn = seg.indexOf("function");
    if (fn >= 0 && seg[fn + 2] !== undefined && seg[fn + 2] !== "{") out.opaque.push("a command that can't be read");
    // A group's brace after the command (zsh's `{ true } always { cmd }`): where a command starts can't be read.
    const start = seg.length - stripPrefixes(seg).length;
    if (!lenient && seg.slice(start + 1).some((w) => w === "{" || w === "}") && !/^(find|xargs|parallel)$/.test(basename(seg[start] ?? "")))
      out.opaque.push("a command that can't be read");
    for (const w of seg) {
      const m = /^([A-Za-z_]\w*)\+?=/.exec(w);
      if (m) (out.assigned ??= []).push(m[1]!);
    }
    const words = stripPrefixes(seg);
    if (words.length === 0) continue;
    out.commands.push(words.join(" "));
    const cmd = basename(words[0]!);
    // A command named by a variable (`$X …`, so `eval $X` too) can't be seen: it asks.
    if (cmd.startsWith("$") || cmd.startsWith("`")) out.opaque.push("a command in a variable");
    // A command word the shell would still rewrite (`{git,push}`, `gi?`, `x)cmd`, `f(){cmd`): which program runs can't be
    // read from it, so it asks. `[` and `[[` are the test commands.
    else if (!lenient && (/[{}()*?[\]$`]/.test(words[0]!) || words[0]!.startsWith("=")) && words[0] !== "[" && words[0] !== "[[")
      out.opaque.push("a command that can't be read");
    // A zsh glob qualifier that runs code (`*(e:cmd:)`, `*(+fn)`) in any word.
    if (!lenient && words.some((w) => /\([^()\s]*(e[^\w\s]|\+)/.test(w))) out.opaque.push("a command that can't be read");
    // `[[ … ]] cmd`: zsh's short `if`, the command after the test.
    if (words[0] === "[[") {
      const close = words.indexOf("]]");
      if (close >= 0 && close < words.length - 1) merge(out, parseShell(quoteWords(words.slice(close + 1)), depth + 1));
    }
    // A here-string fed to anything but a data reader (`sh <<< 'cmd'`, `xargs git <<< push`): its word is code.
    const here = words.findIndex((w) => /^\d*<<</.test(w));
    if (here >= 0 && !readsData(words.slice(0, here))) {
      const code = words[here]!.replace(/^\d*<<</, "") || words[here + 1];
      if (code) {
        merge(out, parseShell(code, depth + 1));
        for (const line of xargsLine(words.slice(0, here), code)) merge(out, parseShell(line, depth + 1));
      }
    }
    if (SHELLS.has(cmd)) {
      const i = shellCodeAt(words);
      if (i >= 0 && words[i + 1] !== undefined) merge(out, parseShell(words[i + 1]!, depth + 1));
      else if (i >= 0) out.opaque.push(`${cmd} -c with no command`);
    } else if (cmd === "source" || cmd === ".") {
      out.opaque.push(cmd);
      const file = words[1];
      // Literal: no variable, pattern or substitution, not another user's ~, not a device or process file (`/dev/stdin`).
      // Only on the line itself, never inside `bash -c`, `env -C`, `find -execdir` or `$(…)`, where the folder or HOME may differ;
      // with a slash (a bare name is looked up in PATH first).
      if (depth === 0 && file?.includes("/") && !/[$`*?[\]{}<>()]/.test(file) && !/^-|^~[^/]|^\/(dev|proc)\/|(^|\/)\.\.(\/|$)/.test(file))
        (out.sourced ??= []).push(file);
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
    } else if (RUNS_REST.has(cmd)) {
      // A program that runs the rest of its line as a command (`setsid git push`, `taskset 1 git push`): every place the
      // command could start is checked, and a code option's value (`flock f -c '…'`, `su -c '…'`) as shell code.
      const rest = words.slice(1);
      for (let k = 0; k < rest.length; k++) {
        if (/^-\w*c$|^--command$/.test(rest[k]!) && rest[k + 1] !== undefined) merge(out, parseShell(rest[k + 1]!, depth + 1));
        const joined = /^-\w*c(.+)$|^--command=(.*)$/.exec(rest[k]!);
        if (joined) merge(out, parseShell(joined[1] ?? joined[2] ?? "", depth + 1));
        if (!rest[k]!.startsWith("-")) merge(out, parseShell(quoteWords(rest.slice(k)), depth + 1));
      }
      // watch and parallel hand their words to a shell, joined.
      if (cmd === "watch" || cmd === "parallel") merge(out, parseShell(rest.filter((w) => !w.startsWith("-")).join(" "), depth + 1));
    } else if (cmd === "trap") {
      // `trap 'code' SIGNAL`: the code runs later, in this shell.
      const code = words.slice(1).find((w) => w !== "--" && !/^-[lp]$/.test(w));
      if (code !== undefined) merge(out, parseShell(code, depth + 1));
    } else if (cmd === "alias") {
      for (const w of words.slice(1)) if (w.includes("=")) merge(out, parseShell(w.slice(w.indexOf("=") + 1), depth + 1));
    } else if (cmd === "mapfile" || cmd === "readarray") {
      // `-C code`: run for each line read.
      const at = words.findIndex((w) => /^-\w*C/.test(w));
      const joined = at >= 0 ? /^-\w*C(.+)$/.exec(words[at]!) : null;
      if (joined) merge(out, parseShell(joined[1]!, depth + 1));
      else if (at >= 0 && words[at + 1] !== undefined) merge(out, parseShell(words[at + 1]!, depth + 1));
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
  if (from.assigned) (into.assigned ??= []).push(...from.assigned);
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
    } else if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w) || w === "(" || w === "{" || w === "!" || KEYWORDS.has(w)) i++;
    // A function's definition (`f() {`, `function f {`): its body is the command.
    else if (/^[A-Za-z_][\w-]*\(\)$/.test(w)) i++;
    else if (w === "function") i += 2;
    // `coproc cmd`, `coproc NAME { cmd; }`.
    else if (w === "coproc") i += words[i + 2] === "{" ? 2 : 1;
    // `case x in` and an arm's pattern (`x)`, `(x|y)`): the command follows.
    else if (w === "case") {
      const at = words.indexOf("in", i);
      i = at < 0 ? words.length : at + 1;
    } else if (/^\(?[^()]*\)$/.test(w)) i++;
    else break;
  }
  return words.slice(i).filter((w) => w !== ")" && w !== "}");
}

/**
 * Tokenise into simple commands. Handles quotes, escapes, `;` `&&` `||` `|` `&` newlines, `$(…)`,
 * backticks and `<(…)`. Redirections are kept as words (`>file`), which is what policy patterns expect.
 * A heredoc's body (`<<X`, `<<-X`, `<<'X'`, `<<"X"`) given to a command that reads data (`cat`, `tee`, `grep`:
 * DATA_READERS) is data: it's skipped from the newline after its line to the delimiter, and only an unquoted body's
 * `$(…)` and backticks are checked. Any other command's body (`bash <<EOF`, a loop's `done <<EOF`), one whose delimiter
 * isn't a plain word, and one that never ends are checked as commands. A here-string (`<<<word`) likewise: data for a
 * data reader, code otherwise. `${…}` and `$[…]` are one word: their `<<` starts no heredoc.
 */
function split(
  input: string,
  inert = false,
): { segments: string[][]; substitutions: string[]; lenient: string[]; pipedIntoShell: boolean; unreadable: boolean } {
  const segments: string[][] = [];
  const substitutions: string[] = [];
  const lenient: string[] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let pipedIntoShell = false;
  let afterPipe = false;
  /** Something on the line the parser can't place (zsh's several names before `()`): it asks. */
  let unreadable = false;
  /** Heredocs started on the current line: their bodies follow its newline, in order. */
  let heredocs: { delimiter: string; tabs: boolean; quoted: boolean; owner: string[] }[] = [];

  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  /** Commands whose output goes on into a pipe: a heredoc they read may reach what's at the other end. */
  const piped = new Set<string[]>();
  /** What each piped command's output goes into: an interpreter (`cat <<EOF | python3`) takes it as its own code. */
  const pipedInto = new Map<string[], string[]>();
  let lastPiped: string[] | undefined;
  const endSegment = (pipe = false) => {
    endWord();
    if (pipe) piped.add(words);
    if (afterPipe && lastPiped) pipedInto.set(lastPiped, words);
    lastPiped = pipe ? words : undefined;
    if (words.length) {
      const run = stripPrefixes(words);
      // `| bash`, `| env X=1 bash`: a shell reading the pipe.
      const shell =
        basename(run[0] ?? "") === "env"
          ? stripPrefixes(withoutValueOptions(run.slice(1), ENV_VALUE_OPTIONS).filter((w) => !/^-/.test(w)))
          : run;
      if (afterPipe && SHELLS.has(basename(shell[0] ?? "")) && shellCodeAt(shell) < 0) pipedIntoShell = true;
      segments.push(words);
    }
    words = [];
    afterPipe = pipe;
  };

  let i = 0;
  const n = input.length;
  /** Heredoc bodies' places in the input, and the ones that may be data. */
  const bodies: Array<[number, number]> = [];
  const data: Array<{ body: string; quoted: boolean; owner: string[] }> = [];
  /** The commands heredocs are given to, by name: a function by one of those names would get the body instead. */
  const owners = new Set<string>();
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
    if (c === "$" && input[i + 1] === "'") {
      // `$'…'`: backslash escapes, `\'` among them, don't end it.
      let j = i + 2;
      while (j < n && input[j] !== "'") j += input[j] === "\\" ? 2 : 1;
      word += "$" + input.slice(i + 2, Math.min(j, n));
      inWord = true;
      i = j + 1;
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
        } else if (q === "\\" && input[i + 1] === "\n") {
          i += 2; // a line continuation: the delimiter goes on
        } else if (q === "$" && (input[i + 1] === "'" || input[i + 1] === '"')) {
          i++; // $'EOF', $"EOF": the quotes follow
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
    if (c === "$" && (input[i + 1] === "{" || input[i + 1] === "[")) {
      // A parameter expansion or arithmetic: one word, its `<<` no heredoc (`${x#<<}`, `$[1<<2]`).
      const open = input[i + 1]!;
      const close = open === "{" ? "}" : "]";
      let j = i + 2;
      for (let depth = 1; j < n && depth > 0; j++) {
        if (input[j] === "\\") j++;
        else if (input[j] === "'" || input[j] === '"') {
          // A quoted part (`${x:-'}'}`): its braces don't count.
          const end = input.indexOf(input[j]!, j + 1);
          j = end < 0 ? n : end;
        } else if (input[j] === open) depth++;
        else if (input[j] === close) depth--;
      }
      word += input.slice(i, j);
      // Its `$(…)` and backticks still run (`${x:-$(cmd)}`, `$[1+$(cmd)]`).
      substitutions.push(...bodySubstitutions(input.slice(i + 2, j - 1)));
      inWord = true;
      i = j;
      continue;
    }
    if ((c === "$" || c === "<" || c === ">" || (c === "=" && !inWord)) && input[i + 1] === "(") {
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
          let ended = false;
          const from = i;
          while (i < n) {
            const end = input.indexOf("\n", i);
            let line = input.slice(i, end < 0 ? n : end);
            i = end < 0 ? n : end + 1;
            // An unquoted body's backslash-newline joins lines, the delimiter's line too (`tr\` then `ue` ends `<<true`).
            while (!h.quoted && /(^|[^\\])(\\\\)*\\$/.test(line) && i < n) {
              const more = input.indexOf("\n", i);
              line = line.slice(0, -1) + input.slice(i, more < 0 ? n : more);
              i = more < 0 ? n : more + 1;
            }
            if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.delimiter) {
              ended = true;
              break;
            }
            body += line + "\n";
          }
          bodies.push([from, i]);
          owners.add(basename(stripPrefixes(h.owner)[0] ?? ""));
          // Data only for a data reader, with a plain delimiter that was found, and only if nothing on the whole line hands
          // it on (decided at the end); otherwise all of it is checked as commands (`bash <<EOF` runs it; a body that never
          // ends may be the shell's own lines).
          if (inert || !ended || !/^[A-Za-z_][\w.-]*$/.test(h.delimiter) || !readsData(h.owner))
            substitutions.push(body, ...xargsLine(h.owner, body));
          else data.push({ body, quoted: h.quoted, owner: h.owner });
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
      if (input[i + 1] === "&") {
        endSegment(true); // |&: stdout and stderr into the next command
        i += 2;
      } else if (input[i + 1] === "|") {
        endSegment();
        i += 2;
      } else {
        endSegment(true);
        i++;
      }
      continue;
    }
    if (c === "(" && inWord && words[words.length - 1] === "function" && /^[\w-]+$/.test(word)) {
      // `function f(cmd)`: the name ends here, and a subshell is the body.
      endWord();
      continue;
    }
    if (c === "(" && inWord && /^[A-Za-z_][\w-]*$/.test(word) && /^\(\s*\)/.test(input.slice(i))) {
      // A function's definition (`f(){ …; }`, `f( ) {`): the name and `()` are one word, and what follows is the body,
      // read as commands of its own (a `{` right after it is the group's, not part of the name). Only at a command's
      // start: zsh defines every word before `()` (`cat x() { sh; }` redefines cat), which can't be followed.
      if (words.some((w) => w !== "{" && w !== "!" && w !== "function" && !KEYWORDS.has(w))) unreadable = true;
      const head = /^\(\s*\)/.exec(input.slice(i))![0];
      word += "()";
      endWord();
      i += head.length;
      continue;
    }
    if (c === "(" && !inWord) {
      const [inner, next] = balanced(input, i + 1);
      // A case arm's pattern in its `(x|y)` spelling, right after `in`, `;;` or `;&`: a pattern, not a subshell.
      if (/^[^\s;&(){}`$]+$/.test(inner) && caseArm(input.slice(0, i))) {
        i = next;
        continue;
      }
      // Subshell: parse the contents as their own commands.
      endSegment();
      const sub = split(inner, true); // a subshell's output may go anywhere: its heredocs are code
      for (const s of sub.segments) segments.push(s);
      substitutions.push(...sub.substitutions);
      lenient.push(...sub.lenient);
      pipedIntoShell ||= sub.pipedIntoShell;
      unreadable ||= sub.unreadable;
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
  // A body is data only if nothing outside the bodies can hand it to a shell: a pipe from its own command (`cat <<EOF | sh`)
  // or from a group (`{ cat <<EOF; } | sh`), `>(…)`, `exec`, a subshell, a file descriptor beyond 2, or a shell or `source`
  // run anywhere on the line (`cat > x.sh <<EOF …; bash x.sh`). A pipe or a `{ …; } > file` elsewhere on the line doesn't
  // reach it (`cat > notes.md <<'EOF' …; ls | head`).
  let outside = "";
  let at = 0;
  for (const [a, b] of bodies) {
    outside += input.slice(at, a);
    at = b;
  }
  outside += input.slice(at);
  // A plain function's definition (`mk(){ …; }`) isn't a subshell: its `()` doesn't count, and its body's commands are
  // checked below like the line's own. Not one named for a command the line could mean instead (`cat(){ sh; }`).
  const plain = outside.replace(FUNCTION_HEAD, (all, before: string, name: string) =>
    NOT_FUNCTION_NAMES.has(name) || DATA_READERS.has(name) || INTERPRETERS.has(name) || RUNS_REST.has(name) || owners.has(name)
      ? all
      : `${before}${name}`,
  );
  const handsOn =
    /[})]\s*\||[<>]\(|[()]|\bexec\b|\bcoproc\b|(?<![\w.-])[3-9]\s*[<>]|[<>]&\s*[3-9]/.test(plain) ||
    segments.some((w) => {
      const first = stripPrefixes(w)[0] ?? "";
      const cmd = basename(first);
      // A command in a variable (`"$1" x`, `$@`): it may be anything, the file the body wrote too.
      if (/^[$`]/.test(first)) return true;
      // A program run by its path (`./x.sh`, maybe the file the body wrote), or one made runnable.
      if (first.includes("/") || cmd === "chmod") return true;
      // A line that points a command's name elsewhere (`alias cat=sh`, `hash -p /bin/sh python3`, `PATH=…`), a program
      // that runs another (`setsid sh x.sh`), or make (it runs what a Makefile says).
      if (cmd === "alias" || cmd === "hash" || cmd === "enable" || cmd === "make" || RUNS_REST.has(cmd)) return true;
      if (w.some((x) => /^(PATH|BASH_ENV|ENV|ZDOTDIR)\+?=/.test(x))) return true;
      return SHELLS.has(cmd) || cmd === "source" || cmd === "." || cmd === "env" || cmd === "eval" || cmd === "xargs";
    });
  for (const d of data) {
    const into = pipedInto.get(d.owner);
    const toInterpreter = into !== undefined && !piped.has(into) && INTERPRETERS.has(basename(stripPrefixes(into)[0] ?? ""));
    if (handsOn) substitutions.push(d.body);
    // Checked only because its command's output goes on into a pipe: commands in it are checked, as before, but text the
    // shell would only rewrite (`{"a": 1}`, `[b]`) isn't a command there (`| sh` itself asks).
    else if (piped.has(d.owner) && !toInterpreter) lenient.push(d.body);
    else if (!d.quoted) substitutions.push(...bodySubstitutions(d.body));
  }
  return { segments, substitutions, lenient, pipedIntoShell, unreadable };
}

/** `xargs cmd` fed words (`xargs git <<< push`): the command line it runs, `xargs cmd words…`, checked too. */
function xargsLine(owner: string[], input: string): string[] {
  const run = stripPrefixes(owner.filter((w) => !w.startsWith("<<")));
  if (basename(run[0] ?? "") !== "xargs") return [];
  return [`${quoteWords(run)} ${input.replace(/\s+/g, " ").trim()}`];
}

/** The command a heredoc or here-string feeds only reads data (DATA_READERS), whatever its options. */
function readsData(words: string[]): boolean {
  const run = stripPrefixes(words);
  const cmd = basename(run[0] ?? "");
  return DATA_READERS.has(cmd) || INTERPRETERS.has(cmd);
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

/**
 * Whether what comes before a `(` leaves it at a case arm's pattern: right after `case WORD in` or an arm's `;;`/`;&`,
 * with `case` a command (not an argument or a comment) and no `esac` since.
 */
function caseArm(before: string): boolean {
  // Quoted text first (`echo "a;case x" in`), then comments: neither opens a case.
  const code = before.replace(/'[^']*'|"(\\.|[^"\\])*"/g, "''").replace(/(^|[\s;&|])#[^\n]*/g, "$1");
  const cases = [...code.matchAll(/(^|[;&|\n(){}]|\b(?:then|do|else))\s*case\s/g)].length;
  const ends = [...code.matchAll(/(^|[;&|\n\s])esac\b/g)].length;
  if (cases <= ends) return false;
  return /(^|[;&|\n(){}]|\b(?:then|do|else))\s*case\s+\S+\s+in\s*$/.test(code) || /[^;];;&?\s*$|[^;];&\s*$/.test(code);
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
