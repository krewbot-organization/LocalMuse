/** What a paused reply says, in place of "Stopped". */
export const SLEEP_NOTE = "Paused: your Mac went to sleep";

/** What the agent is told on wake, in the chat whose reply was paused. */
export const RESUME_PROMPT =
  "The Mac went to sleep in the middle of your last reply and it was cut off. It's awake again: carry on from where you stopped. Don't redo what you already did.";

/** The end of every keep-awake offer: what no setting prevents. */
export const STILL_SLEEPS =
  "Two things still put it to sleep: closing the lid (unless an external display is connected), and running on battery.";

export interface MacSleepDeps {
  /** Stops running replies and background passes, saying `note`; the chats whose reply stopped. */
  pause(note: string): string[];
  /** A background check-in stopped too (it runs again on wake). */
  checkInStopped(): boolean;
  /** Tells the other devices (`{t:"sleeping"}`), and any that connect until `awake`; how many were connected. */
  tellDevices(): Promise<number>;
  awake(): void;
  resume(chatId: string): void;
  keepAwake(): boolean;
  mainChatId(): string;
  chatTitle(chatId: string): string;
  /** "5:11 PM" in the person's time zone. */
  clockTime(ms: number): string;
  offer(chatId: string, text: string): void;
  now?: () => number;
}

interface Sleep {
  at: number;
  paused: Set<string>;
  checkIn: boolean;
  devices: number;
}

/**
 * The Mac running the assistant going to sleep and waking (decisions of 2026-11-15, sleep Q3–Q6 and the
 * after-sleep card). Its app says so: before sleeping, running replies pause and the other devices are told;
 * on wake, each paused reply carries on by itself, and while keep awake is off the Mac says what the sleep got
 * in the way of (a reply, a check-in, a connected device) and offers keep awake, every time.
 */
export class MacSleep {
  private sleep: Sleep | undefined;

  constructor(private readonly d: MacSleepDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  async willSleep(): Promise<void> {
    const paused = this.d.pause(SLEEP_NOTE);
    const checkIn = this.d.checkInStopped();
    // A second notice before waking (a sleep that was cancelled, then a real one) adds to the first.
    const s = (this.sleep ??= { at: this.now(), paused: new Set(), checkIn: false, devices: 0 });
    for (const c of paused) s.paused.add(c);
    s.checkIn ||= checkIn;
    s.devices += await this.d.tellDevices();
  }

  didWake(): void {
    const s = this.sleep;
    this.sleep = undefined;
    this.d.awake();
    if (!s) return;
    if (!this.d.keepAwake()) {
      const chats = s.paused.size ? [...s.paused] : s.checkIn || s.devices ? [this.d.mainChatId()] : [];
      const text = chats.length ? this.story(s) : "";
      for (const chatId of chats) this.d.offer(chatId, text);
    }
    for (const chatId of s.paused) this.d.resume(chatId);
  }

  /** What happened, for the offer: when, how long, and what it got in the way of. */
  private story(s: Sleep): string {
    const minutes = Math.max(1, Math.round((this.now() - s.at) / 60_000));
    const lasted = minutes < 60 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${Math.round(minutes / 6) / 10} hours`;
    const what = [
      ...[...s.paused].map((c) => `your reply in "${this.d.chatTitle(c)}" paused (it carried on after)`),
      ...(s.checkIn ? ["a check-in waited (it runs again now)"] : []),
      ...(s.devices ? [`${s.devices === 1 ? "your other device" : "your other devices"} couldn't reach KrewBot`] : []),
    ];
    return [
      `Your Mac went to sleep at ${this.d.clockTime(s.at)} for ${lasted}.`,
      `While it slept: ${what.join("; ")}.`,
      "Keep it awake while it's plugged in, so this doesn't happen again?",
      STILL_SLEEPS,
    ].join(" ");
  }
}
