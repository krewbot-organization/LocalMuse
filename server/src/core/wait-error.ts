/**
 * An error whose answer is to make the same call again a little later (a move under way, a connection coming back):
 * not the model's failure, so a run's repeat count (turns/repeats.ts) skips it (ToolResult.wait).
 */
export class WaitError extends Error {}
