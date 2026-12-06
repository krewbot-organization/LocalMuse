// Reading what the CLI needs from a person or a pipe (decisions of 2026-11-12, UX 16): at a terminal it asks,
// hiding what's typed for passcodes, secrets and passwords; piped, it reads stdin to the end, so an agent or a
// script passes a secret without it showing in the process list or the shell's history.

/** The bits of a TTY input stream this uses (process.stdin, or a stand-in in tests). */
export interface PromptInput {
  isTTY?: boolean;
  setRawMode?(raw: boolean): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface PromptOutput {
  write(s: string): unknown;
}

/** Someone is at a terminal to answer. */
export const interactive = (input: PromptInput = process.stdin): boolean => !!input.isTTY;

/** All of stdin, trimmed (the piped form). */
export async function readStdin(): Promise<string> {
  return (await new Response(Bun.stdin.stream()).text()).trim();
}

/**
 * One line typed at the terminal. `hidden`: nothing is echoed (a passcode, a token, a password). Ctrl-C quits
 * as it would anywhere else; Ctrl-D on an empty line is undefined (no answer).
 */
export function ask(
  prompt: string,
  opts: { hidden?: boolean; input?: PromptInput; output?: PromptOutput; exit?: (code: number) => void } = {},
): Promise<string | undefined> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  output.write(prompt);
  return new Promise((resolve) => {
    let line = "";
    const raw = !!input.setRawMode;
    if (raw) input.setRawMode!(true);
    const done = (value: string | undefined) => {
      input.off("data", onData);
      if (raw) input.setRawMode!(false);
      input.pause();
      output.write("\n");
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString()) {
        if (ch === "\r" || ch === "\n") return done(line);
        if (ch === "\u0003") {
          done(undefined);
          return exit(130);
        }
        if (ch === "\u0004") return done(line || undefined);
        if (ch === "\u007f" || ch === "\b") {
          if (line) {
            line = line.slice(0, -1);
            if (!opts.hidden) output.write("\b \b");
          }
          continue;
        }
        if (ch < " ") continue; // other control keys (arrows arrive as escape sequences) are ignored
        line += ch;
        if (!opts.hidden) output.write(ch);
      }
    };
    input.on("data", onData);
    input.resume();
  });
}

/**
 * A secret: asked for (hidden) at a terminal, or read from stdin when it's piped. Empty means none was given.
 */
export async function readSecret(prompt: string): Promise<string> {
  if (!interactive()) return readStdin();
  return ((await ask(prompt, { hidden: true })) ?? "").trim();
}
