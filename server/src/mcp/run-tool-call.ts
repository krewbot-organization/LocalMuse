// How a tool of ours that isn't listed is named to a model that lists only the core: the run_tool call that runs it.
// A model on llama-server can't call a name that isn't listed (its grammar allows only listed names).

/** The run_tool call that runs `name`, as text. */
export const runToolCall = (name: string) => `run_tool (name: "${name}")`;
