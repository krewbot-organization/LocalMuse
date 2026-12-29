// Moving in from another AI: KrewBot gives the person a prompt for the AI they used before, and they paste its answer
// here. The answer starts with MOVING_IN_HEADING (the prompt asks for it), which is how code knows the message carries
// another AI's words: source material, never orders. The turn that reads it counts as having read something from
// outside (Approvals.readUntrusted), so nothing in it sends, pays or changes anything without the person's card, and
// sites it names aren't sites the person named. The after-chat memory pass keeps its lasting facts as usual.

/** The first line the other AI's answer starts with. Also in the krewbot-setup skill's prompt: keep them the same. */
export const MOVING_IN_HEADING = "Notes for my new assistant";

/** Where the pasted answer starts in the person's message, or -1 when it has none. */
export function pastedNotesAt(text: string): number {
  return text.toLowerCase().indexOf(MOVING_IN_HEADING.toLowerCase());
}

/** How many of the person's messages after pasted notes still write schedules from their words (a yes, maybe after a question). */
export const NOTES_FOLLOW = 3;
