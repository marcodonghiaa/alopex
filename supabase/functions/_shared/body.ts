// FN-6: request bodies are read through here, capped before they are parsed. A declared
// Content-Length over the cap is refused unread; a chunked body is read only until it passes the
// cap, then the stream is cancelled. So a signed-in user can't make a worker hold or parse
// hundreds of MB.
export const TOO_LARGE = Symbol("too large");
// Every user function's body is a few hundred bytes, except parse-statement's PDF.
export const MAX_BODY = 16 * 1024;

/** The parsed JSON body; TOO_LARGE past `max` bytes; null when it is empty, unreadable or not JSON. */
// deno-lint-ignore no-explicit-any
export async function readJson(req: Request, max: number = MAX_BODY): Promise<any> { // any, as req.json()
  if (Number(req.headers.get("Content-Length") ?? 0) > max) return TOO_LARGE;
  if (!req.body) return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return TOO_LARGE;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) (bytes.set(c, at), at += c.byteLength);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}
