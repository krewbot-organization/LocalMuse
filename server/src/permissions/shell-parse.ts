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

const SHELLS = new Set(["sh", "bash", "rbash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "mksh", "yash"]);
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
  (
    "setsid stdbuf ionice taskset chrt unbuffer xvfb-run flock runuser su sg chroot nsenter unshare script watch parallel busybox repeat jobs emulate " +
    "npx bunx uvx xcrun strace ltrace fakeroot pkexec systemd-run entr sandbox-exec dtach screen tmux ts nix-shell direnv"
  ).split(" "),
);
/** Runners whose program is a word on the line: the line runs a written file only if that program does. */
const PROGRAM_RUNNERS = new Set("npx bunx uvx xcrun strace ltrace fakeroot pkexec systemd-run entr sandbox-exec direnv".split(" "));
/** tmux commands that run a shell command; the others run none. */
const TMUX_RUNS = new Set(
  "new-session new new-window neww split-window splitw respawn-pane respawnp respawn-window respawnw run-shell run if-shell if send-keys send".split(
    " ",
  ),
);
/** Options that take a value: tmux's own, send-keys' and the other commands'. */
const TMUX_VALUE_OPTIONS = /^-[LSfT]$/;
const TMUX_SEND_VALUE_OPTIONS = /^-[tN]$/;
const TMUX_COMMAND_VALUE_OPTIONS = /^-[tscnFexylpw]$/;
/** Keys send-keys names rather than types. */
const TMUX_KEYS =
  /^(Enter|C-[a-z[\]\\]|M-\w|Escape|Space|Tab|BTab|BSpace|Up|Down|Left|Right|Home|End|PPage|NPage|PageUp|PageDown|IC|DC|F\d+)$/;
/** The words without their redirections: those aren't where a command starts. */
function withoutRedirections(given: string[]): string[] {
  const words: string[] = [];
  for (let k = 0; k < given.length; k++) {
    if (/^\d*(<|>|>>|&>|<>|>&|<&)$/.test(given[k]!)) k++;
    else if (!/^\d*[<>&]/.test(given[k]!)) words.push(given[k]!);
  }
  return words;
}

/** tmux commands that run nothing (without a format): the words of any other one are all read as commands. */
const TMUX_QUIET = new Set(
  (
    "display-message display capture-pane capturep list-sessions ls list-windows lsw list-panes lsp list-clients lsc has-session has " +
    "kill-session kill-window killw kill-pane killp select-window selectw select-pane selectp rename-window renamew rename-session " +
    "attach-session attach detach-client detach resize-pane resizep wait-for wait show-options show"
  ).split(" "),
);
/** Where a runner's subcommand that starts a program is in its words, or -1. */
function subcommandAt(cmd: string, words: string[]): number {
  const subs = SUBCOMMAND_RUNNERS[cmd];
  if (!subs) return -1;
  const k = words.findIndex((w, i) => i > 0 && subs.includes(w));
  // A two-word subcommand: its second word is part of it.
  return k > 0 && words[k + 1] === "run" && words[k] === "tool" ? k + 1 : k;
}

/** The words a tmux line runs as shell (send-keys' lines typed into a pane too); none when the tmux command runs nothing. */
function tmuxWords(words: string[]): string[] {
  // tmux's own command option, a chain of commands or a format: every word, as the other runners.
  if (words.some((w, k) => (k > 0 && /^-\w*c$/.test(w) && words.indexOf(w) < 3) || /(^|\\);$/.test(w) || w.includes("#(")))
    return words.slice(1);
  let k = 1;
  const options = (values: RegExp) => {
    while (k < words.length && words[k]!.startsWith("-") && words[k] !== "--") k += values.test(words[k]!) ? 2 : 1;
    if (words[k] === "--") k++;
  };
  options(TMUX_VALUE_OPTIONS);
  const sub = words[k++] ?? "";
  if (TMUX_QUIET.has(sub)) return [];
  if (!TMUX_RUNS.has(sub)) return words.slice(1);
  options(sub === "send-keys" || sub === "send" ? TMUX_SEND_VALUE_OPTIONS : TMUX_COMMAND_VALUE_OPTIONS);
  const rest = words.slice(k);
  if (sub !== "send-keys" && sub !== "send") return rest;
  // Typed back to back; a key ends a line: each line is read on its own, and each word too.
  const lines: string[] = [""];
  for (const w of rest) {
    if (TMUX_KEYS.test(w)) lines.push("");
    else lines[lines.length - 1] += w;
  }
  return [...lines.filter(Boolean), ...rest.filter((w) => !TMUX_KEYS.test(w))];
}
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
/** A name a function may not take without the line becoming unreadable (see NOT_FUNCTION_NAMES). */
const FUNCTION_NAME_TAKEN = (name: string) =>
  NOT_FUNCTION_NAMES.has(name) || DATA_READERS.has(name) || INTERPRETERS.has(name) || RUNS_REST.has(name) || SHELLS.has(name);
/** Programs whose words are shell code, each. */
const SHELL_STRING_RUNNERS = new Set(["tmux", "screen", "nix-shell", "dtach", "ts"]);
/** A package tool's subcommands that run the rest of the line as a command. */
const SUBCOMMAND_RUNNERS: Record<string, string[]> = {
  npm: ["exec", "x"],
  yarn: ["exec", "dlx"],
  pnpm: ["exec", "dlx"],
  bun: ["x"],
  uv: ["run", "tool"],
  poetry: ["run"],
  pipenv: ["run"],
  pipx: ["run"],
  bundle: ["exec"],
  conda: ["run"],
  pixi: ["run", "exec"],
  hatch: ["run"],
  pdm: ["run"],
  rye: ["run"],
  mise: ["exec", "x"],
  asdf: ["exec"],
  nix: ["run", "shell", "develop"],
  dotnet: ["tool"],
};
/** git's options before its subcommand that take the next word as their value. */
const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
  "--super-prefix",
]);

/**
 * Whether git's or gh's subcommand can't be read from these words (the program first): it comes from a variable, a
 * substitution or a placeholder, or, when the words get more from their input, it's missing. What git or gh does
 * depends on it.
 */
function subcommandUnknown(given: string[], fromInput: boolean): boolean {
  // Redirections aren't arguments: a bare redirection takes the next word as its file.
  const words: string[] = [];
  for (let k = 0; k < given.length; k++) {
    if (/^\d*(<|>|>>|&>|<>|>&|<&)$/.test(given[k]!)) k++;
    else if (!/^\d*[<>]/.test(given[k]!)) words.push(given[k]!);
  }
  const cmd = basename(words[0] ?? "");
  if (cmd !== "git" && cmd !== "gh") return false;
  let i = 1;
  if (cmd === "git") while (i < words.length && words[i]!.startsWith("-")) i += GIT_GLOBAL_VALUE_OPTIONS.has(words[i]!) ? 2 : 1;
  const subs = cmd === "gh" ? words.slice(i, i + 2).filter((w) => !w.startsWith("-")) : words.slice(i, i + 1);
  if (subs.some((w) => /[$`]/.test(w) || w === "{}")) return true;
  return fromInput && subs.length < (cmd === "gh" ? 2 : 1);
}

/** The values of a program's options that are commands or shell code it runs. */
function codeOptions(cmd: string, words: string[]): string[] {
  const out: string[] = [];
  const valueOf = (names: string[]) => {
    for (let k = 1; k < words.length; k++) {
      const w = words[k]!;
      for (const n of names) {
        if (w === n && words[k + 1] !== undefined) out.push(words[k + 1]!);
        else if (n.startsWith("--") && w.startsWith(`${n}=`)) out.push(w.slice(n.length + 1));
      }
    }
  };
  const restAfter = (names: string[]) => {
    const k = words.findIndex((w, j) => j > 0 && names.includes(w));
    if (k >= 0 && k + 1 < words.length) out.push(quoteWords(words.slice(k + 1).filter((w) => w !== ";" && w !== "{}" && w !== "+")));
  };
  const sub = words.find((w, j) => j > 0 && !w.startsWith("-"));
  if (cmd === "git") {
    valueOf(["-x", "--exec"]);
    if (sub === "bisect") restAfter(["run"]);
    if (sub === "submodule" && words.includes("foreach"))
      out.push(
        words
          .slice(words.indexOf("foreach") + 1)
          .filter((w) => !w.startsWith("-"))
          .join(" "),
      );
  }
  if (cmd === "fd" || cmd === "fdfind") restAfter(["-x", "--exec", "-X", "--exec-batch"]);
  if (cmd === "tar" || cmd === "gtar" || cmd === "bsdtar") {
    valueOf(["-I", "--use-compress-program", "--to-command", "-F", "--info-script", "--new-volume-script"]);
    for (const w of words) if (/^--checkpoint-action=(exec|shell)=/.test(w)) out.push(w.replace(/^--checkpoint-action=\w+=/, ""));
  }
  if (cmd === "sort") valueOf(["--compress-program"]);
  if (cmd === "man") valueOf(["-P", "--pager", "-H", "--html"]);
  if (cmd === "zip") valueOf(["-TT", "--unzip-command"]);
  if (cmd === "rg") valueOf(["--pre"]);
  return out;
}

/** A program's options that run code KrewBot can't read. */
function unreadableOptions(cmd: string, words: string[]): boolean {
  const rest = words.slice(1);
  if (/^(vim?|nvim|ex|view|vimdiff|gvim|mvim)$/.test(cmd)) return rest.some((w) => /^(-c|--cmd|-S|\+)/.test(w));
  if (cmd === "less" || cmd === "more") return rest.some((w) => /^\+.*!/.test(w) || /^--?(lesskey|lesskey-src)/.test(w));
  if (cmd === "gdb" || cmd === "lldb")
    return rest.some((w) => /^(-ex|--eval-command|-x|--command|-ix|-iex|-o|-O|-s|--source)$/.test(w) || /^--eval-command=/.test(w));
  if (cmd === "expect") return rest.some((w) => /^-\w*c/.test(w));
  return false;
}

/** Programs that run what a file in the folder says (a Makefile, package.json's scripts, a justfile, project tasks…). */
const BUILD_RUNNERS = new Set(
  "make gmake just ninja task npm yarn pnpm hatch pdm rye pixi mise pipenv deno rake composer tox nox poe".split(" "),
);
/** bun's own commands that run no package.json script; anything else may. */
const BUN_NOT_SCRIPTS = new Set(
  "test install i add a remove rm update upgrade x build pm link unlink init create outdated publish patch".split(" "),
);
/** A build runner in these words: one above, or bun running a package.json script (those are shell code). */
const buildRunner = (w: string[]) => {
  const run = stripPrefixes(w);
  const cmd = basename(run[0] ?? "");
  if (BUILD_RUNNERS.has(cmd)) return true;
  if (cmd !== "bun") return false;
  const sub = run.slice(1).find((x) => !x.startsWith("-"));
  return sub !== undefined && !BUN_NOT_SCRIPTS.has(sub) && !/\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(sub);
};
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
  const { segments, substitutions, lenient: piped, pipedIntoShell, unreadable, handsOn, data, expanded, literal } = split(input, depth > 0);
  if (handsOn) RUNS_TEXT.add(out);
  const evaluates = evaluatesValues(expanded, segments, depth > 0, literal);
  // A line continuation in some places: where it goes can't be read for sure.
  if (/(^|[^\\])(\\\\)*[$<>=`]\\\n|(^|[^\\])(\\\\)*\\\n[({[]/.test(literal)) out.opaque.push("a command that can't be read");
  if (evaluates) out.opaque.push(evaluates);
  if (pipedIntoShell) out.opaque.push("piped into a shell");
  if (unreadable) out.opaque.push("a command that can't be read");
  for (const sub of substitutions) merge(out, parseShell(sub, depth + 1));
  // A piped body's lines are text going into the pipe: a command among them runs nothing.
  for (const body of piped) merge(out, parseShell(body, depth + 1, true), false);
  for (const seg of segments) {
    // zsh's `function a b { …; }` defines both names (`function cat x { sh; }` redefines cat): it can't be followed.
    const fn = seg.indexOf("function");
    if (fn >= 0 && seg[fn + 2] !== undefined && seg[fn + 2] !== "{") out.opaque.push("a command that can't be read");
    // A function named for a command the line could mean (the reader a heredoc goes to): can't be followed.
    if (fn >= 0 && seg[fn + 1] !== undefined && FUNCTION_NAME_TAKEN(seg[fn + 1]!.replace(/\(\)$/, "")))
      out.opaque.push("a command that can't be read");
    // zsh's autoload: a file's text becomes a function.
    if (basename(stripPrefixes(seg)[0] ?? "") === "autoload") out.opaque.push("a command that can't be read");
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
    if (subcommandUnknown(words, false)) out.opaque.push("a command that can't be read");
    for (const code of codeOptions(cmd, words)) merge(out, parseShell(code, depth + 1));
    if (unreadableOptions(cmd, words)) out.opaque.push("a command that can't be read");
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
      if (cmd === "xargs" && firstCmd >= 0 && subcommandUnknown(rest.slice(firstCmd), true))
        out.opaque.push("a command that can't be read");
    } else if (RUNS_REST.has(cmd) || subcommandAt(cmd, words) > 0) {
      // A program that runs the rest of its line as a command (`setsid git push`, `taskset 1 git push`): every place the
      // command could start is checked, and a code option's value (`flock f -c '…'`, `su -c '…'`) as shell code.
      const rest = withoutRedirections(
        cmd === "tmux" ? tmuxWords(words) : words.slice(RUNS_REST.has(cmd) ? 1 : subcommandAt(cmd, words) + 1),
      );
      // Where the program may start: the first word that isn't an option, and each next one while the word before it
      // could be an option's value. Every word is still read as a possible command below.
      const starts = new Set<number>();
      for (let k = 0; k < rest.length; k++) {
        if (rest[k]!.startsWith("-")) continue;
        starts.add(k);
        if (k === 0 || !rest[k - 1]!.startsWith("-")) break;
      }
      // A runner that starts a named program: an option after the program's last possible start is
      // the program's own.
      const named = PROGRAM_RUNNERS.has(cmd) || !RUNS_REST.has(cmd);
      const ownOptions = named && starts.size ? Math.max(...starts) : rest.length;
      const codeOption = (w: string) => /^-\w*c$|^--(command|run|call)$/.test(w) || (cmd === "entr" && w === "-s");
      for (let k = 0; k < rest.length; k++) {
        if (k < ownOptions && codeOption(rest[k]!) && rest[k + 1] !== undefined) merge(out, parseShell(rest[k + 1]!, depth + 1));
        const joined = k < ownOptions ? /^-\w*c(.+)$|^--(?:command|run|call)=(.*)$/.exec(rest[k]!) : null;
        if (joined) merge(out, parseShell(joined[1] ?? joined[2] ?? "", depth + 1));
        // A program can't run the shell's own builtins, so a dot argument isn't a command there.
        // A variable where the program may start is read as the command; after that it's an argument.
        if (!rest[k]!.startsWith("-") && rest[k] !== "." && rest[k] !== ".." && (starts.has(k) || !/^[$`]/.test(rest[k]!)))
          merge(out, parseShell(quoteWords(rest.slice(k)), depth + 1));
        if (SHELL_STRING_RUNNERS.has(cmd) && !rest[k]!.startsWith("-")) merge(out, parseShell(rest[k]!, depth + 1));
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
      const ex = words.findIndex((w) => w === "-exec" || w === "-execdir" || w === "-ok" || w === "-okdir");
      if (ex >= 0 && subcommandUnknown(words.slice(ex + 1), false)) out.opaque.push("a command that can't be read");
      if (ex >= 0) merge(out, parseShell(quoteWords(words.slice(ex + 1).filter((w) => w !== ";" && w !== "{}" && w !== "+")), depth + 1));
    }
  }
  // A build runner runs what a file says, in its own language: a body written on its line
  // can't be read as the commands it would run.
  if (data.length && segments.some(buildRunner)) out.opaque.push("a command that can't be read");
  // A data reader's heredoc body is data unless something on the line, nested commands and another body's
  // substitutions included, could run what it wrote: then it's checked as commands.
  const runs = data.map((d) => (d.quoted ? [] : bodySubstitutions(d.body).map((s) => parseShell(s, depth + 1))));
  const handedOn = RUNS_TEXT.has(out) || runs.some((r) => r.some((p) => RUNS_TEXT.has(p)));
  data.forEach((d, k) => {
    if (handedOn) merge(out, parseShell(d.body, depth + 1));
    // Checked only because its command's output goes on into a pipe: commands in it are checked, as before, but text the
    // shell would only rewrite (`{"a": 1}`, `[b]`) isn't a command there (`| sh` itself asks).
    else if (d.piped) merge(out, parseShell(d.body, depth + 1, true), false);
    else for (const p of runs[k]!) merge(out, p);
  });
  return out;
}

/** Parses whose line, or a command nested in it, could run a file's text as shell code: a heredoc body there is code. */
const RUNS_TEXT = new WeakSet<ParsedCommand>();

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

function merge(into: ParsedCommand, from: ParsedCommand, runs = true) {
  if (runs && RUNS_TEXT.has(from)) RUNS_TEXT.add(into);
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
    // A wrapper given by its path too.
    const name = basename(w);
    if (PREFIX_WORDS.has(name)) {
      // The wrapper's own options (and their values), and timeout's duration, aren't the command it runs.
      i++;
      while (i < words.length && words[i]!.startsWith("-") && words[i] !== "--") i += PREFIX_VALUE_OPTIONS[name]?.has(words[i]!) ? 2 : 1;
      if (words[i] === "--") i++;
      if (name === "timeout" && i < words.length) i++;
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
): {
  segments: string[][];
  substitutions: string[];
  lenient: string[];
  pipedIntoShell: boolean;
  unreadable: boolean;
  /** Something on the line itself could run a file's text as shell code. */
  handsOn: boolean;
  /** Data readers' heredoc bodies, data unless the whole line, nested commands included, could run them (parseShell). */
  data: Array<{ body: string; quoted: boolean; piped: boolean }>;
  /** The line's text the shell expands (see evaluatesValues), and the same with its single-quoted text. */
  expanded: string;
  literal: string;
} {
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
  /**
   * The line as the shell reads its syntax: quoted text, escaped characters, comments and heredoc bodies left out, and
   * substitutions as a placeholder (their commands are parsed on their own). A bracket left in it
   * is the shell's: a subshell, a function's head, a case pattern.
   */
  let shape = "";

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
        shape += "_";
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
      shape += "''";
      i = j + 1;
      continue;
    }
    if (c === "'") {
      const end = input.indexOf("'", i + 1);
      const stop = end < 0 ? n : end;
      word += input.slice(i + 1, stop);
      inWord = true;
      shape += "''";
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      i++;
      inWord = true;
      shape += '""';
      while (i < n && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < n && '"\\$`'.includes(input[i + 1]!)) {
          word += input[i + 1];
          i += 2;
        } else if (input[i] === "$" && input[i + 1] === "{") {
          // A part the reader can't follow for sure makes the line unreadable, so the guard asks. Otherwise it ends at
          // its matching brace; its substitutions run.
          let j = i + 2;
          for (let depth = 1; j < n && depth > 0; j++) {
            if (input[j] === "\\") j++;
            else if (input[j] === "'" || input[j] === '"' || input[j] === "`") unreadable = true;
            else if (input[j] === "{") depth++;
            else if (input[j] === "}") depth--;
          }
          if (unreadable) {
            // Where the word ends can't be known: the rest of the line is one word, and the guard asks.
            word += input.slice(i);
            i = n;
            break;
          }
          word += input.slice(i, j);
          substitutions.push(...bodySubstitutions(input.slice(i + 2, j - 1)));
          i = j;
        } else if (arithmeticAt(input, i)) {
          // Arithmetic, not commands; its substitutions run (evaluatesValues reads the rest).
          const a = arithmeticAt(input, i)!;
          unreadable ||= a.unsure;
          substitutions.push(...bodySubstitutions(a.expr));
          word += "$((…))";
          i = a.next;
        } else if (input[i] === "$" && input[i + 1] === "(") {
          const [inner, next, unsure] = balanced(input, i + 2);
          unreadable ||= unsure;
          substitutions.push(inner);
          word += "$(…)";
          i = next;
        } else if (input[i] === "`") {
          const end = backtickEnd(input, i);
          if (end < 0 || /\\`/.test(input.slice(i + 1, end))) unreadable = true;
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
      shape += "<<<";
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
      shape += " <<_ ";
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
        else if (input[j] === "'" || input[j] === '"' || input[j] === "`") {
          // A part the reader can't follow for sure makes the line unreadable, so the guard asks.
          unreadable = true;
          const end = input.indexOf(input[j]!, j + 1);
          j = end < 0 ? n : end;
        } else if (input[j] === open) depth++;
        else if (input[j] === close) depth--;
      }
      word += input.slice(i, j);
      // Some forms in it may run text: the line can't be read for sure.
      shape += /[<>]\(/.test(input.slice(i + 2, j - 1)) || /^\$\{[(~]/.test(input.slice(i, j)) ? "$()" : "$_";
      if (/[<>]\(/.test(input.slice(i + 2, j - 1))) unreadable = true;
      // Its `$(…)` and backticks still run (`${x:-$(cmd)}`, `$[1+$(cmd)]`).
      substitutions.push(...bodySubstitutions(input.slice(i + 2, j - 1)));
      inWord = true;
      i = j;
      continue;
    }
    if (arithmeticAt(input, i)) {
      // Arithmetic, not commands; its substitutions run (evaluatesValues reads the rest).
      const a = arithmeticAt(input, i)!;
      unreadable ||= a.unsure;
      substitutions.push(...bodySubstitutions(a.expr));
      word += "$((…))";
      inWord = true;
      shape += "$_";
      i = a.next;
      continue;
    }
    if ((c === "$" || c === "<" || c === ">" || (c === "=" && !inWord)) && input[i + 1] === "(") {
      const [inner, next, unsure] = balanced(input, i + 2);
      unreadable ||= unsure;
      substitutions.push(inner);
      // A whole word that names a program by looking it up is that program.
      const named = /^\s*(?:which|command\s+-v|type\s+-P)\s+([\w.+-]+)\s*$/.exec(inner)?.[1];
      word += c === "$" && !inWord && named && /^([ \t\n;&|)]|$)/.test(input.slice(next)) ? named : "$(…)";
      inWord = true;
      shape += "$_";
      i = next;
      continue;
    }
    if (c === "`") {
      const end = backtickEnd(input, i);
      if (end < 0 || /\\`/.test(input.slice(i + 1, end))) unreadable = true;
      substitutions.push(input.slice(i + 1, end < 0 ? n : end));
      word += "`…`";
      inWord = true;
      shape += "$_";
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
      shape += c;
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
      shape += input[i + 1] === "&" ? "&&" : c;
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
      shape += input[i + 1] === "&" || input[i + 1] === "|" ? c + input[i + 1] : c;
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
      shape += "()";
      endWord();
      i += head.length;
      continue;
    }
    if (c === "(" && !inWord) {
      const [inner, next, unsure] = balanced(input, i + 1);
      unreadable ||= unsure;
      // A case arm's pattern in its `(x|y)` spelling, right after `in`, `;;` or `;&`: a pattern, not a subshell.
      shape += "()";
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
      shape += c;
      i++;
      continue;
    }
    // An unquoted zsh glob qualifier that runs code (`*(e:cmd:)`, `*(+fn)`): it can't be followed.
    if (c === "(" && inWord && /^\([^()\s]*(e[^\w\s]|\+)/.test(input.slice(i))) unreadable = true;
    word += c;
    inWord = true;
    shape += c;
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
  const plain = (text: string) =>
    text.replace(FUNCTION_HEAD, (all, before: string, name: string) =>
      NOT_FUNCTION_NAMES.has(name) || DATA_READERS.has(name) || INTERPRETERS.has(name) || RUNS_REST.has(name) || owners.has(name)
        ? all
        : `${before}${name}`,
    );
  const runsText = (w: string[]): boolean => {
    const first = stripPrefixes(w)[0] ?? "";
    const cmd = basename(first);
    // A runner: the program it starts decides.
    const at = w.length - stripPrefixes(w).length;
    // A build runner: what it runs comes from a file in the folder.
    if (buildRunner(w)) return true;
    const sub = subcommandAt(cmd, w.slice(at));
    if (PROGRAM_RUNNERS.has(cmd) || sub > 0) {
      const inner = w.slice(at + (PROGRAM_RUNNERS.has(cmd) ? 1 : sub + 1));
      const program = inner.findIndex((x) => !x.startsWith("-") && !/^\w+=/.test(x));
      return program < 0 || inner.some((x) => /^-\w*c$|^--(command|run)/.test(x)) || runsText(inner.slice(program));
    }
    {
      // A command in a variable (`"$1" x`, `$@`): it may be anything, the file the body wrote too.
      if (/^[$`]/.test(first)) return true;
      // A program run by its path (`./x.sh`, maybe the file the body wrote), or one made runnable.
      if (first.includes("/") || cmd === "chmod") return true;
      // A line that points a command's name elsewhere (`alias cat=sh`, `hash -p /bin/sh python3`, `PATH=…`), a program
      // that runs another (`setsid sh x.sh`), or make (it runs what a Makefile says).
      if (cmd === "alias" || cmd === "hash" || cmd === "enable" || buildRunner(w) || RUNS_REST.has(cmd)) return true;
      // Builtins that expand a value again, and a prompt the shell expands.
      if (/^(declare|typeset|local|readonly|compgen|complete)$/.test(cmd)) return true;
      if (w.some((x) => /^(PATH|BASH_ENV|ENV|ZDOTDIR|PS[0-9]|PROMPT_COMMAND)\+?=/.test(x))) return true;
      return SHELLS.has(cmd) || cmd === "source" || cmd === "." || cmd === "env" || cmd === "eval" || cmd === "xargs";
    }
  };
  const handsOn =
    /\bexec\b|\bcoproc\b|(?<![\w.-])[3-9]\s*[<>]|[<>]&\s*[3-9]/.test(plain(outside)) ||
    // The shell's own brackets (a subshell, a group or subshell piped on, a function named for a command): not the ones
    // in quoted text or an escaped one, nor one of a substitution, whose commands
    // parseShell checks for one that could run the text.
    /[})]\s*\||[()]/.test(plain(shape)) ||
    segments.some(runsText);
  // What the shell expands on the line: quoted heredoc bodies and single-quoted text aren't, an unquoted body is.
  const unquoted = data.filter((d) => !d.quoted).map((d) => d.body);
  const expanded = [blankSingleQuoted(outside), ...unquoted].join("\n");
  const literal = [outside, ...unquoted].join("\n");
  const bodiesData = data.map((d) => {
    const into = pipedInto.get(d.owner);
    const toInterpreter = into !== undefined && !piped.has(into) && INTERPRETERS.has(basename(stripPrefixes(into)[0] ?? ""));
    return { body: d.body, quoted: d.quoted, piped: piped.has(d.owner) && !toInterpreter };
  });
  return { segments, substitutions, lenient, pipedIntoShell, unreadable, handsOn, data: bodiesData, expanded, literal };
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
  if (DATA_READERS.has(cmd) || INTERPRETERS.has(cmd)) return true;
  // git reads its message from the body.
  if (cmd !== "git") return false;
  const sub = run.slice(1).find((w, k, a) => !w.startsWith("-") && a[k - 1] !== "-c" && a[k - 1] !== "-C");
  const message = run.some((w, k) => (w === "-F" || w === "--file") && run[k + 1] === "-") || run.includes("--file=-");
  return message && (sub === "commit" || sub === "tag" || sub === "notes");
}

/** The command substitutions an unquoted heredoc body runs (`$(…)`, backticks); the rest of it is text. */
function bodySubstitutions(body: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\") i++;
    else if (arithmeticAt(body, i)) {
      const a = arithmeticAt(body, i)!;
      out.push(...(a.unsure ? [UNSURE] : bodySubstitutions(a.expr)));
      i = a.next - 1;
    } else if (body[i] === "$" && body[i + 1] === "(") {
      const [inner, next, unsure] = balanced(body, i + 2);
      out.push(unsure ? UNSURE : inner);
      i = next - 1;
    } else if (body[i] === "`") {
      const end = backtickEnd(body, i);
      out.push(end < 0 || /\\`/.test(body.slice(i + 1, end)) ? UNSURE : body.slice(i + 1, end));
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

/**
 * Stands for a substitution in a heredoc body that can't be followed for sure: parsed, it's a command in a variable, so
 * the guard asks.
 */
const UNSURE = "$UNSURE";

/** Arithmetic at `i`: its expression and the index after it; undefined when it's a subshell instead. */
function arithmeticAt(s: string, i: number): { expr: string; next: number; unsure: boolean } | undefined {
  if (!s.startsWith("$((", i)) return undefined;
  const [expr, next, unsure] = balanced(s, i + 3, true);
  return s[next] === ")" ? { expr, next: next + 1, unsure } : undefined;
}

/** Where the backtick substitution opened at `i` ends, or -1. */
function backtickEnd(s: string, i: number): number {
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === "\\") j++;
    else if (s[j] === "`") return j;
  }
  return -1;
}

/**
 * Read up to the matching `)` starting after an opening `(`. Returns [contents, index after `)`, unsure]. Quotes,
 * escapes, backticks, comments and heredoc bodies are skipped as the shell does; `unsure` when something
 * in it can't be followed for sure, so the guard asks.
 */
function balanced(s: string, start: number, arithmetic = false): [string, number, boolean] {
  let depth = 1;
  let i = start;
  let unsure = false;
  const heredocs: Array<{ delimiter: string; tabs: boolean }> = [];
  // The shell's blanks are space, tab and newline only.
  const wordStart = (k: number) => k === start || /[ \t\n;&|()]/.test(s[k - 1]!);
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\") i += 2;
    else if (c === "'" && s[i - 1] === "$") {
      let j = i + 1;
      while (j < s.length && s[j] !== "'") j += s[j] === "\\" ? 2 : 1;
      i = j + 1;
    } else if (c === "'") {
      const end = s.indexOf("'", i + 1);
      i = end < 0 ? s.length : end + 1;
    } else if (c === '"' || c === "`") {
      let j = i + 1;
      while (j < s.length && s[j] !== c) {
        if (s[j] === "\\") j++;
        else if (c === '"' && s[j] === "$" && s[j + 1] === "(") {
          const [, next, u] = balanced(s, j + 2);
          unsure ||= u;
          j = next - 1;
        } else if (c === '"' && s[j] === "`") unsure = true;
        j++;
      }
      i = j + 1;
    } else if (c === "$" && s[i + 1] === "{") {
      let j = i + 2;
      for (let d = 1; j < s.length && d > 0; j++) {
        if (s[j] === "\\") j++;
        else if (/['"`]/.test(s[j]!)) unsure = true;
        else if (s[j] === "{") d++;
        else if (s[j] === "}") d--;
      }
      i = j;
    } else if (c === "#" && wordStart(i) && !arithmetic) {
      const end = s.indexOf("\n", i);
      i = end < 0 ? s.length : end;
    } else if (c === "<" && s[i + 1] === "<" && s[i + 2] !== "<" && !arithmetic) {
      const m = /^<<(-?)[ \t]*(['"]?)([A-Za-z_][\w.-]*)\2(?=[ \t\n;&|<>()]|$)/.exec(s.slice(i));
      if (m) heredocs.push({ delimiter: m[3]!, tabs: m[1] === "-" });
      else unsure = true;
      i += m ? m[0].length : 2;
    } else if (c === "\n" && heredocs.length) {
      i++;
      for (const d of heredocs) {
        let found = false;
        while (i < s.length) {
          const end = s.indexOf("\n", i);
          const line = s.slice(i, end < 0 ? s.length : end);
          i = end < 0 ? s.length : end + 1;
          if ((d.tabs ? line.replace(/^\t+/, "") : line) === d.delimiter) {
            found = true;
            break;
          }
        }
        if (!found) unsure = true;
      }
      heredocs.length = 0;
    } else {
      if (!arithmetic && /^case[ \t\n]/.test(s.slice(i)) && wordStart(i)) unsure = true;
      if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return [s.slice(start, i), i + 1, unsure];
      i++;
    }
  }
  return [s.slice(start), s.length, true];
}

/** Variables the shell fills with data: never numbers for sure. */
const DATA_SPECIALS =
  /(^|[^\w])(REPLY|_|BASH_REMATCH|MAPFILE|OPTARG|COPROC|BASH_COMMAND|BASH_ARGV0?|BASH_SOURCE|FUNCNAME|READLINE_LINE|DIRSTACK|PWD|OLDPWD|COMP_\w+|match|MATCH|reply|argv)(?!\w)/;
const DECLARERS = /^(declare|typeset|local|readonly|export|integer|float)$/;
/** Variables a shell or a program runs as code. */
const CODE_VARIABLES =
  /^(PS[0-9]|PROMPT_COMMAND|PROMPT[0-9]?|RPROMPT[0-9]?|RPS[0-9]|SPROMPT|PAGER|MANPAGER|GIT_PAGER|EDITOR|VISUAL|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS|SSH_ASKPASS|GIT_EXTERNAL_DIFF|GIT_PROXY_COMMAND|GIT_CONFIG\w*|GIT_EXEC_PATH|GIT_TEMPLATE_DIR|LESSOPEN|LESSCLOSE|BROWSER|FCEDIT|PERL5OPT|PYTHONSTARTUP|NODE_OPTIONS|BASH_ENV|ENV|ZDOTDIR|FPATH|fpath|precmd_functions|preexec_functions|chpwd_functions|TRAP[A-Z]+)$/;
/** A program that runs nothing it's given as code: fine as a pager or an editor. */
const PLAIN_PROGRAMS = new Set(["", "cat", "less", "more", "most", "true", "false", ":"]);
/** git settings whose value is a command git runs. */
const GIT_CODE_KEYS =
  /^(alias\.|core\.(pager|editor|sshcommand|fsmonitor|hookspath|askpass|gitproxy|alternaterefscommand)|sequence\.editor|diff\.external|diff\..+\.(textconv|command)|merge\..+\.driver|filter\.|credential\.|gpg\.|pager\.|interactive\.difffilter|uploadpack\.packobjectshook|include|remote\..+\.(receivepack|uploadpack|proxy|vcs)|http\.proxy|ssh\.|protocol\.|url\.|submodule\.|mergetool\.|difftool\.|sendemail\.|web\.browser|browser\.|man\.|instaweb\.|receive\.procreceiverefs)/i;
/** The variables a builtin sets from outside, as written; undefined if none. */
function namesSet(cmd: string, run: string[]): string[] | undefined {
  const words = run.slice(1);
  const values: Record<string, string> = { read: "pdtnNui", mapfile: "dnOsuCc", readarray: "dnOsuCc", wait: "", vared: "" };
  if (cmd === "printf") {
    const v = words.findIndex((w) => /^-\w*v/.test(w));
    if (v < 0) return undefined;
    return [/^-\w*v(.+)$/.exec(words[v]!)?.[1] ?? words[v + 1] ?? ""];
  }
  if (cmd === "getopts") return [words[1] ?? "", "OPTARG"];
  if (cmd === "wait") {
    const p = words.indexOf("-p");
    return p < 0 ? undefined : [words[p + 1] ?? ""];
  }
  if (!(cmd in values)) return undefined;
  const out: string[] = [];
  for (let k = 0; k < words.length; k++) {
    const w = words[k]!;
    if (/^\d*[<>]/.test(w)) {
      if (/^\d*(<|>|>>)$/.test(w)) k++;
      continue;
    }
    const opt = /^-([A-Za-z]+)$/.exec(w);
    if (opt) {
      // An option that takes a value takes the next word; an array option names the array.
      if (cmd === "read" && opt[1]!.endsWith("a")) out.push(words[++k] ?? "");
      else if (values[cmd]!.includes(opt[1]!.slice(-1))) k++;
      continue;
    }
    out.push(w);
  }
  return out;
}

/**
 * A command that prints only a number, whatever the input. Earlier stages of a pipeline are checked as commands on
 * their own.
 */
function numericCommand(command: string): boolean {
  // A plain pipeline only.
  if (/\|\||&|;|#|\n|`|\$\(/.test(command)) return false;
  // Only the last stage's output counts: the others are checked as commands where they stand. Stages that keep
  // numbers numbers may follow.
  const stages = command
    .trim()
    .split("|")
    .map((x) => x.trim());
  const keeps = /^((head|tail)(\s+-n)?\s*[-+]?\d+|sort(\s+-[nru]+)*|uniq|tr -d ' '|xargs)$/;
  while (stages.length > 1 && keeps.test(stages[stages.length - 1]!)) stages.pop();
  const last = stages[stages.length - 1]!;
  const earlier = stages.slice(0, -1).filter((x) => !keeps.test(x));
  const before = earlier[earlier.length - 1] ?? "";
  const file = `("[^"\`]*"|'[^']*'|[^\\s;&|<>\`'"]+)`;
  return (
    new RegExp(`^wc\\s+-[lcwm]+(\\s*<\\s*${file})?$`).test(last) ||
    // One file or stdin, no options that print file names.
    new RegExp(`^grep\\s+(-[ciEFvwxs]*\\s+)*-[ciEFvwxs]*c[ciEFvwxs]*\\s+${file}(\\s+${file})?$`).test(last) ||
    // Line numbers.
    (/^grep\s+(-[iEFvwxsn]*\s+)*-[iEFvwxs]*n[iEFvwxs]*\s/.test(before) && /^cut\s+-d\s*(:|':'|":")\s*-f\s*1$/.test(last)) ||
    /^(nproc(\s+--all)?|id\s+-[ug]|getconf\s+(_NPROCESSORS_ONLN|_NPROCESSORS_CONF|PAGESIZE|PAGE_SIZE|LONG_BIT|ARG_MAX))$/.test(last) ||
    /^seq(\s+(-?\d+|\$\w+|"\$\w+"|\$\{\w+\})){1,3}$/.test(last) ||
    /^date(\s+-u)?\s+['"]?\+(%[0-9]?[sNYmdHMSjuwVGgyCeklI]|[-:./_T0-9])+['"]?$/.test(last) ||
    // The size.
    /^stat\s+(-c\s*['"]?%s|--format=['"]?%s|-f\s*['"]?%z)['"]?\s+[^\s;&|<>$`]+$/.test(last) ||
    /^git\s+rev-list\s+--count(\s+[^\s;&|<>$`]+)+$/.test(last)
  );
}

/** zsh options and bash ones that make the shell expand a value again. */
const EXPANDING_OPTIONS = /^(no)?(promptsubst|globsubst|rcexpandparam|magicequalsubst|shwordsplit|promptbang|promptpercent)$/;

/**
 * Whether the line may have the shell evaluate a value in a way the reader can't follow for sure. `text` is the line
 * with single-quoted text blanked.
 * Returns the reason, or undefined.
 */
function evaluatesValues(raw: string, words: string[][], nested: boolean, quoted = raw): string | undefined {
  const reason = "a value the shell evaluates as code";
  const text = raw.replace(/\\\n/g, "");
  /** A value from outside, or one that isn't a number for sure, is on the line. */
  let outside = DATA_SPECIALS.test(text) || /\$\{?[0-9@*]|\bset\s+--?(\s|$)|\bshift\b/.test(text);
  // Each assignment, read with its quotes.
  const q = quoted.replace(/\\\n/g, "");
  for (const m of q.matchAll(/(?:^|[\s;&|(){}!`,"'])([A-Za-z_]\w*)(\[[^\]]*\])?\+?=(?!=)/g)) {
    const at = m.index! + m[0].length;
    const dq = q[at] === '"' ? 1 : 0;
    const ends = (k: number) => (!dq || q[k] === '"') && /^([\s;&|)]|$)/.test(q.slice(k + dq));
    // Arithmetic: a number.
    const a = arithmeticAt(q, at + dq);
    if (a && ends(a.next)) continue;
    // A command that prints only a number.
    if (q.startsWith("$(", at + dq) && !a) {
      const [inner, next] = balanced(q, at + dq + 2);
      if (numericCommand(inner) && ends(next)) continue;
    }
    // A length.
    const len = /^\$\{#\w+\}/.exec(q.slice(at + dq));
    if (len && ends(at + dq + len[0].length)) continue;
    // A copy of another variable, cut by a plain pattern, counts as that variable does. Not a special one or a
    // default.
    const copy = /^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*(?:(?:%%?|##?|\/\/?)[^\s$`[\]\\'"{}]*)?\})/.exec(q.slice(at + dq));
    if (copy && ends(at + dq + copy[0].length)) continue;
    // A number, or text with nothing the shell expands or reads as a subscript.
    if (/^(?:'[^'$`[\]\\]*'|"[^"$`[\]\\]*"|[^\s;&|()'"$`[\]\\<>])*(?=[\s;&|)]|$)/.test(q.slice(at))) continue;
    outside = true;
  }
  // A command's output counts, unless it prints a number for sure.
  if (/`/.test(text)) outside = true;
  for (const m of text.matchAll(/\$\((?!\()/g)) if (!numericCommand(balanced(text, m.index! + 2)[0])) outside = true;
  // The same inside arithmetic.
  for (const m of text.matchAll(/\$\(\(/g)) {
    const a = arithmeticAt(text, m.index!);
    if (a && bodySubstitutions(a.expr).some((c) => !numericCommand(c))) return reason;
  }
  for (const m of text.matchAll(/\$\{(\w+):?=/g)) {
    outside = true;
    if (CODE_VARIABLES.test(m[1]!)) return reason; // `: ${PS4:=…}`
  }
  for (const seg of words) {
    for (const w of seg) {
      // A variable a program runs, set on the line.
      const a = /^([A-Za-z_]\w*)\+?=(.*)$/s.exec(w);
      if (a && CODE_VARIABLES.test(a[1]!) && !PLAIN_PROGRAMS.has(a[2]!)) return reason;
    }
    const run = stripPrefixes(seg);
    const cmd = basename(run[0] ?? "");
    if (cmd === "let" && (outside || nested)) return reason;
    // Builtins and commands that evaluate or run text.
    if ((cmd === "compgen" || cmd === "complete") && run.some((w) => /^-\w*[WCF]/.test(w))) return reason;
    if (cmd === "compctl" || cmd === "at" || cmd === "batch" || (cmd === "print" && run.some((w) => /^-\w*P/.test(w)))) return reason;
    const names = namesSet(cmd, run);
    if (names) {
      outside = true;
      // A name that isn't plain, or one a program runs.
      if (names.some((w) => /[[$`]/.test(w) || CODE_VARIABLES.test(w))) return reason;
    }
    // A C-style loop is arithmetic, read below; a loop without a list takes the arguments.
    if ((cmd === "for" || cmd === "select") && run.length > 1) {
      const items = run.slice(run.indexOf("in") + 1);
      if (CODE_VARIABLES.test(run[1] ?? "")) return reason;
      // Numbers.
      const numbers = (x: string) => /^(\d+|\{\d+\.\.\d+(\.\.\d+)?\})$/.test(x);
      // The words of a command that prints only numbers.
      // Only with one such loop on the line: the list is read from the line's text.
      const oneLoop = (q.match(/\bfor\s+\w+\s+in\b/g) ?? []).length === 1;
      const listed = oneLoop ? /\bfor\s+\w+\s+in\s+\$\(([^()]*)\)\s*[;\n]/.exec(q)?.[1] : undefined;
      const fromNumbers = items.length === 1 && items[0] === "$(…)" && listed !== undefined && numericCommand(listed);
      // Words written out, with nothing the shell expands or globs, count like a literal assignment's value.
      const written = (x: string) => /^([^\s$`[\]\\*?'"]|'[^'$`[\]\\]*'|"[^"$`[\]\\]*")+$/.test(x);
      const listText = oneLoop ? (/\bfor\s+\w+\s+in\s+([^;\n]*)[;\n]/.exec(q)?.[1]?.trim().split(/\s+/) ?? []) : [];
      const writtenOut = items.length > 0 && listText.length === items.length && listText.every(written);
      if (!(run.includes("in") && items.length && (items.every(numbers) || fromNumbers || writtenOut))) outside = true;
    }
    if (cmd === "unset" && run.some((w) => /\[/.test(w))) return reason;
    if ((cmd === "[" || cmd === "test") && run.some((w, k) => w === "-v" && /\[/.test(run[k + 1] ?? ""))) return reason;
    if (DECLARERS.test(cmd)) {
      const opts = run
        .slice(1)
        .filter((w) => /^[-+]/.test(w))
        .join("");
      // Some declarations evaluate their values.
      if (/[inEF]/.test(opts) || cmd === "integer" || cmd === "float") return reason;
      let inList = false;
      for (const w of run.slice(1).filter((x) => !/^[-+]/.test(x))) {
        // The words of a literal list after its first are its items.
        if (inList) {
          inList = !w.endsWith(")");
          continue;
        }
        inList = /^[A-Za-z_]\w*\+?=\(/.test(w) && !w.endsWith(")");
        const name = w.replace(/\+?=.*$/s, "");
        // A name that isn't literal, a value given to an array, or a list with an expansion.
        if (!/^[A-Za-z_]\w*$/.test(name)) return reason;
        if (w.includes("=") && /[$`]/.test(w) && (/[aA]/.test(opts) || /=\(/.test(w))) return reason;
        if (/=\(\s*\[/.test(w)) return reason;
      }
    }
    if (cmd === "setopt" || cmd === "unsetopt" || cmd === "set" || cmd === "shopt" || cmd === "emulate") {
      if (
        run.some((w) =>
          EXPANDING_OPTIONS.test(
            w
              .replace(/^[-+]o/, "")
              .replace(/_/g, "")
              .toLowerCase(),
          ),
        )
      )
        return reason;
    }
    if (cmd === "git") {
      if (run[1] === "config" || run.includes("config")) if (run.some((w) => GIT_CODE_KEYS.test(w))) return reason;
      for (let k = 1; k < run.length; k++) {
        const kv = run[k] === "-c" ? run[k + 1] : undefined;
        if (kv !== undefined && GIT_CODE_KEYS.test(kv) && !PLAIN_PROGRAMS.has(kv.slice(kv.indexOf("=") + 1))) return reason;
        if (/^--config-env/.test(run[k]!)) return reason;
      }
    }
  }
  // Evaluating expansions; those that only list names don't count.
  if (/\$\{[^}]*@P/.test(text)) return reason;
  if (/\$\{!(?!\w+(\[[@*]\]|[@*])\})/.test(text)) return reason;
  if (/\$\{\([^)]*[e%P~#]/.test(text) || /\$\{~|\$~/.test(text)) return reason;
  // Evaluation in any of its places, with a value from outside on the line or inside nested code: it asks.
  // Double-quoted text counts only for its expansions.
  const bare = expansionsOnly(text);
  const arithmetic =
    // The places the shell evaluates in.
    /\$\(\(|\$\[|(^|[;&|\n{()!]|\b(do|then|else|elif|if|while|until|time|for))[ \t]*\(\(/.test(bare) ||
    /\$\{#?\w+\[(?!-?\d+\]|[@*]\])|\$\w+\[(?!-?\d+\]|[@*]\])|(^|[\s;&|(){}])\w+\[(?!-?\d+\])[^\]\s]*\]\+?=|=\(\s*\[/.test(bare) ||
    /\$\{[^}]*?:(?![-=?+])(?!\s*-?\d+(\s*:\s*-?\d+)?\})/.test(bare) ||
    /\[\[[\s\S]*?\s-(eq|ne|lt|le|gt|ge|v)/.test(bare);
  if (arithmetic && (outside || (nested && /[A-Za-z_]/.test(text)))) return reason;
  return undefined;
}

/** The text with each double-quoted part cut down to its expansions. */
function expansionsOnly(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\") {
      out += text.slice(i, i + 2);
      i++;
      continue;
    }
    if (c !== '"') {
      out += c;
      continue;
    }
    out += '"';
    let j = i + 1;
    while (j < text.length && text[j] !== '"') {
      if (text[j] === "\\") {
        j += 2;
        continue;
      }
      if (text[j] !== "$") {
        j++;
        continue;
      }
      let k = j + 1;
      const open = text[k];
      if (open === "{" || open === "[") {
        const close = open === "{" ? "}" : "]";
        for (let d = 0; k < text.length; k++) {
          if (text[k] === open) d++;
          else if (text[k] === close && --d === 0) break;
        }
        k++;
      } else if (open === "(") k = balanced(text, k + 1, text[k + 1] === "(")[1];
      else {
        while (k < text.length && /\w/.test(text[k]!)) k++;
        if (text[k] === "[") k = text.indexOf("]", k) + 1 || text.length;
      }
      out += text.slice(j, k) + " ";
      j = Math.max(k, j + 1);
    }
    out += '"';
    i = j;
  }
  return out;
}

/** The line with single-quoted text (outside double quotes) and comments blanked, the rest as written. */
function blankSingleQuoted(text: string): string {
  let out = "";
  let dq = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\") {
      out += text.slice(i, i + 2);
      i++;
    } else if (c === '"') {
      dq = !dq;
      out += c;
    } else if (!dq && c === "'") {
      let j = text[i - 1] === "$" ? i + 1 : text.indexOf("'", i + 1);
      if (text[i - 1] === "$") while (j < text.length && text[j] !== "'") j += text[j] === "\\" ? 2 : 1;
      if (j < 0) j = text.length;
      out += "''";
      i = j;
    } else if (!dq && c === "#" && (i === 0 || /[\s;&|(]/.test(text[i - 1]!))) {
      const end = text.indexOf("\n", i);
      i = (end < 0 ? text.length : end) - 1;
    } else out += c;
  }
  return out;
}
