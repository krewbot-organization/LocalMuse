/**
 * The argument the engine adds to a worker's KrewBot tool calls (workers D23, D36): the worker's chat. The
 * server reads and removes it, checks the worker belongs to the token's chat, and acts for the worker.
 */
export const WORKER_ARG = "__krewbot_worker";
