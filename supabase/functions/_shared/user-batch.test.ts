import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { aiBatches, fetchBatchForOneUser, walkNullRows } from "./user-batch.ts";
import { memoryDb } from "./memory-db.test-helper.ts";

const row = (user_id: string, ref: string) => ({ user_id, account_uid: "a", entry_reference: ref, category: null });
const opts = { select: "entry_reference", nullColumn: "category", limit: 40 };

Deno.test("returns rows from a single user, within the limit, skipping excluded users", async () => {
  const db = memoryDb({ transactions: [row("a", "1"), row("b", "2"), row("a", "3"), row("b", "4")] });
  const batch = await fetchBatchForOneUser(db, opts);
  assertEquals(new Set(batch.map((r) => r.user_id)).size, 1);
  assertEquals((await fetchBatchForOneUser(db, { ...opts, limit: 1 })).length, 1);
  assertEquals((await fetchBatchForOneUser(db, { ...opts, excludeUserIds: new Set(["a"]) })).map((r) => r.user_id), ["b", "b"]);
  assertEquals(await fetchBatchForOneUser(db, { ...opts, excludeUserIds: new Set(["a", "b"]) }), []);
  assertEquals(await fetchBatchForOneUser(memoryDb({ transactions: [] }), opts), []);
});

Deno.test("throws when the query fails", async () => {
  const failing = { from: () => ({ select: () => ({ is: () => ({ limit: () => Promise.resolve({ data: null, error: new Error("boom") }) }) }) }) };
  await assertRejects(() => fetchBatchForOneUser(failing, opts), Error, "boom");
});

Deno.test("walkNullRows reaches every row even when filled rows drop out between pages", async () => {
  const names = ["a", "b", "c", "d", "e", "f", "g"];
  const rows = names.map((n, i) => ({ account_uid: "x", entry_reference: n, category: null as string | null, fill: i % 2 === 0 }));
  const db = memoryDb({ transactions: rows });
  const seen: string[] = [];
  const filled = await walkNullRows(db, {
    select: "*",
    nullColumn: "category",
    pageSize: 2,
    handlePage: async (page) => {
      seen.push(...page.map((r) => r.entry_reference));
      const toFill = page.filter((r) => r.fill);
      for (const r of toFill) rows.find((x) => x.entry_reference === r.entry_reference)!.category = "X";
      return toFill.length;
    },
  });
  assertEquals(filled, 4);
  assertEquals(seen, names);
});

Deno.test("walkNullRows stops paging once the time is up", async () => {
  const rows = ["a", "b", "c", "d"].map((n) => ({ account_uid: "x", entry_reference: n, category: null }));
  let pages = 0;
  let checks = 0;
  const filled = await walkNullRows(memoryDb({ transactions: rows }), {
    select: "*", nullColumn: "category", pageSize: 1, timeLeft: () => checks++ < 2,
    handlePage: async () => (pages++, 0),
  });
  assertEquals([pages, filled], [2, 0]);
});

// H252: aiBatches counted rows looked at, so a batch the AI never fills still counted as work,
// and post-sync's catch-up re-sent it to Gemini for up to 10 rounds.
Deno.test("aiBatches counts only batches that changed something; a stuck one counts nothing", async () => {
  const quiet = console.warn;
  console.warn = () => {};
  try {
    const db = memoryDb({ transactions: [row("u1", "r1"), row("u1", "r2"), row("u2", "r3")] });
    const filled = await aiBatches(db, opts, () => true, async (rows) => {
      for (const r of rows) if (r.user_id === "u2") db.tables.transactions.find((t) => t.entry_reference === r.entry_reference)!.category = "Others";
    });
    assertEquals(filled, 1);
    const stuck = memoryDb({ transactions: [row("u1", "r1")] });
    assertEquals(await aiBatches(stuck, opts, () => true, async () => {}), 0);
  } finally {
    console.warn = quiet;
  }
});

// FN-2: aiBatches took "the first" user with empty rows until none were left, so one user with
// thousands of uncategorized rows (add_manual_transaction in a loop) spent the whole AI budget on
// the owner's Gemini key while everyone else's rows waited. Users now take turns, one batch each.
Deno.test("aiBatches gives each user one batch per turn", async () => {
  const rows = [row("a", "1"), row("a", "2"), row("a", "3"), row("b", "4"), row("c", "5"), row("c", "6")];
  const db = memoryDb({ transactions: rows });
  const order: string[] = [];
  await aiBatches(db, { ...opts, limit: 1 }, () => true, async (batch) => {
    order.push(batch[0].user_id);
    for (const r of batch) db.tables.transactions.find((t) => t.entry_reference === r.entry_reference)!.category = "Others";
  });
  assertEquals(order, ["a", "b", "c", "a", "c", "a"]);
});

Deno.test("aiBatches still skips a user whose batch comes back unchanged, while others take turns", async () => {
  const quiet = console.warn;
  console.warn = () => {};
  try {
    const db = memoryDb({ transactions: [row("a", "1"), row("b", "2"), row("b", "3")] });
    const order: string[] = [];
    const filled = await aiBatches(db, { ...opts, limit: 1 }, () => true, async (batch) => {
      order.push(batch[0].user_id);
      if (batch[0].user_id === "b") db.tables.transactions.find((t) => t.entry_reference === batch[0].entry_reference)!.category = "Others";
    });
    assertEquals(order, ["a", "b", "b"]); // a's second, unchanged batch is a stall and isn't handled
    assertEquals(filled, 2);
  } finally {
    console.warn = quiet;
  }
});
