/**
 * An error whose answer is to make the same call again a little later (a move under way, a connection coming back):
 * not the model's failure (ToolResult.wait, turns/repeats.ts). `ms`: the wait its words name; none, "in a moment".
 */
export class WaitError extends Error {
  constructor(
    message: string,
    readonly ms?: number,
  ) {
    super(message);
  }
}
