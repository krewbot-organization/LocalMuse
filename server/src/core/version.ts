/**
 * The release's version, from its tag (QA 2026-11-28: v0.1.1-beta said 0.1.0, typed by hand here). Compiled in by
 * scripts/compile.ts (the Mac app's MARKETING_VERSION), or the image's KREWBOT_VERSION (container/Dockerfile).
 */
export const VERSION = (process.env.KREWBOT_VERSION || "dev").replace(/^v/, "");
