// Settings → Connections' switch for a model whose provider may train on what it gets, for the apps' UI tests:
// serve-for-clients.ts --training. A free model and everything connected are made up; the state and its words are the server's own.
import type { Training } from "../../src/runtime/training.ts";
import type { TestServer } from "./harness.ts";

export function seedTraining(t: TestServer): void {
  const { d } = t.app.services.training as unknown as { d: ConstructorParameters<typeof Training>[0] };
  d.provider = () => ({ id: "opencode-free", known: true });
  d.connected = () => ["mail", "calendar", "messages", "drive"];
}
