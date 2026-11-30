import { assertEquals } from "jsr:@std/assert@1.0.19";
import { readJson, TOO_LARGE } from "./body.ts";

// FN-6: the user functions parsed req.json() whole before any size check, so a signed-in user
// could post hundreds of MB (or a chunked body with no Content-Length) and exhaust the worker.
const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request("http://x/f", { method: "POST", body, headers });

Deno.test("readJson parses a body within the cap; not JSON or no body is null", async () => {
  assertEquals(await readJson(post('{"a":1}'), 100), { a: 1 });
  assertEquals(await readJson(post("not json"), 100), null);
  assertEquals(await readJson(post(null), 100), null);
});

Deno.test("readJson refuses a declared Content-Length over the cap without reading it", async () => {
  let pulled = 0;
  const body = new ReadableStream({ pull: (c) => (pulled++, c.enqueue(new Uint8Array(10))) });
  assertEquals(await readJson(post(body, { "Content-Length": "101" }), 100), TOO_LARGE);
  assertEquals(pulled <= 1, true);
});

Deno.test("readJson stops reading a chunked body as soon as it passes the cap", async () => {
  let pulled = 0;
  let cancelled = false;
  const endless = new ReadableStream({
    pull: (c) => (pulled++, c.enqueue(new TextEncoder().encode("x".repeat(40)))),
    cancel: () => { cancelled = true; },
  });
  assertEquals(await readJson(post(endless), 100), TOO_LARGE);
  assertEquals(pulled < 10, true);
  assertEquals(cancelled, true);
  assertEquals(await readJson(post("x".repeat(101)), 100), TOO_LARGE);
  assertEquals(await readJson(post(`"${"é".repeat(60)}"`), 100), TOO_LARGE); // bytes, not characters
});
