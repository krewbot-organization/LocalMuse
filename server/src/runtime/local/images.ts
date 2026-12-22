// Images in a chat call (OpenAI chat format): what a model that reads none is spared (gate.ts) or refused (summary.ts).

/** A part of a chat call's message that carries an image: image_url, input_image, image, or a file that is
 * one (exact names: an image_generation tool or call isn't a picture). */
export function isImagePart(p: Record<string, unknown>): boolean {
  if (!p || typeof p.type !== "string") return false;
  if (p.type === "image_url" || p.type === "input_image" || p.type === "image") return true;
  if (p.type !== "file") return false;
  const f = (p.file ?? {}) as Record<string, unknown>;
  return [f.file_data, f.url, f.mime_type, f.mimeType].some((v) => typeof v === "string" && /^(data:)?image\//.test(v));
}

/** Whether a chat call's messages hold an image anywhere (a person's message, a tool's result, an old turn). */
export function hasImages(body: Record<string, unknown>): boolean {
  return (
    Array.isArray(body.messages) &&
    (body.messages as Array<Record<string, unknown>>).some(
      (m) => !!m && Array.isArray(m.content) && (m.content as Array<Record<string, unknown>>).some(isImagePart),
    )
  );
}
