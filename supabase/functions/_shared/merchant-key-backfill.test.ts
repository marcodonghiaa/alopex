import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.19";
import { fillMerchantKeys } from "./merchant-key-backfill.ts";
import { memoryDb } from "./memory-db.test-helper.ts";

const tx = (ref: string, creditor: string, over: Record<string, unknown> = {}) => ({
  user_id: "u1", account_uid: "a1", entry_reference: ref, creditor_name: creditor,
  merchant_key: null, custom_name: null, ...over,
});
const alias = (source: string, name: string, created: string, over: Record<string, unknown> = {}) => ({
  user_id: "u1", source_name: source, alias: name, merchant_key: null, created_at: created, ...over,
});
const always = () => true;
const byRef = (db: ReturnType<typeof memoryDb>, ref: string) => db.tables.transactions.find((r) => r.entry_reference === ref)!;

Deno.test("fills keys for rows without one", async () => {
  const db = memoryDb({ transactions: [tx("r1", "Lidl 4521"), tx("r2", "LIDL 4521 MILANO IT")], merchant_aliases: [] });
  const result = await fillMerchantKeys(db, always);
  assertEquals([byRef(db, "r1").merchant_key, byRef(db, "r2").merchant_key], ["lidl", "lidl"]);
  assertEquals(result.keys, 2);
});

// The alias is the database trigger's job when merchant_key is set (20270112000000, tested on a
// real Postgres in merchant-alias-on-key-db.test.js): the backfill writes the key alone.
Deno.test("writes merchant_key only, never custom_name", async () => {
  const db = memoryDb({
    transactions: [tx("r1", "LIDL 4521 MILANO IT"), tx("named", "Lidl 4521", { custom_name: "Mine" })],
    merchant_aliases: [alias("Lidl 4521", "Lidl", "2026-01-01", { merchant_key: "lidl" })],
  });
  await fillMerchantKeys(db, always);
  assertEquals([byRef(db, "r1").custom_name, byRef(db, "r1").merchant_key], [null, "lidl"]);
  assertEquals([byRef(db, "named").custom_name, byRef(db, "named").merchant_key], ["Mine", "lidl"]);
});

Deno.test("dedupes identical alias text, newest wins", async () => {
  const db = memoryDb({
    transactions: [],
    merchant_aliases: [alias("Lidl 4521", " lidl ", "2026-01-01"), alias("LIDL 4521 MILANO IT", "Lidl", "2026-06-01")],
  });
  await fillMerchantKeys(db, always);
  assertEquals(db.tables.merchant_aliases.map((a) => [a.alias, a.merchant_key]), [["Lidl", "lidl"]]);
});

// protects=a user alias is never deleted for sharing a key; fails_when=two names of one vendor collapse and the older alias is lost
Deno.test("keeps aliases with different text sharing a key", async () => {
  const db = memoryDb({
    transactions: [],
    merchant_aliases: [alias("ACME* Pro Sub", "Acme Pro", "2026-01-01"), alias("Acme", "Acme Credits", "2026-06-01")],
  });
  await fillMerchantKeys(db, always);
  assertEquals(db.tables.merchant_aliases.map((a) => [a.alias, a.merchant_key]), [["Acme Pro", "acme"], ["Acme Credits", "acme"]]);
});

Deno.test("same created_at: the first source_name wins, like the SQL", async () => {
  const db = memoryDb({
    transactions: [],
    merchant_aliases: [alias("Lidl 4521 Milano IT", "Lidl", "2026-01-01"), alias("Lidl 4521", "Lidl", "2026-01-01")],
  });
  await fillMerchantKeys(db, always);
  assertEquals(db.tables.merchant_aliases.map((a) => a.source_name), ["Lidl 4521"]);
});

Deno.test("two PayPal-source aliases both survive, unkeyed", async () => {
  const db = memoryDb({
    transactions: [],
    merchant_aliases: [alias("PAYPAL *P1A2B3C4D5", "Gym", "2026-01-01"), alias("PAYPAL *P9F8E7D6C5", "Club", "2026-06-01")],
  });
  await fillMerchantKeys(db, always);
  assertEquals(db.tables.merchant_aliases.map((a) => [a.alias, a.merchant_key]), [["Gym", null], ["Club", null]]);
});

Deno.test("stops when time is up", async () => {
  const db = memoryDb({ transactions: [tx("r1", "Lidl 4521")], merchant_aliases: [alias("Lidl 4521", "Lidl", "2026-01-01")] });
  assertEquals(await fillMerchantKeys(db, () => false), { keys: 0, aliases: 0 });
  assertEquals([byRef(db, "r1").merchant_key, db.tables.merchant_aliases[0].merchant_key], [null, null]);
});

// protects=blank names never block the backfill; fails_when=rows without a possible key are refetched ahead of real ones
Deno.test("blank names are skipped, so they never starve real rows", async () => {
  const db = memoryDb({ transactions: [tx("a1", ""), tx("a2", "   "), tx("z", "Lidl 4521")], merchant_aliases: [] });
  assertEquals(await fillMerchantKeys(db, always, 1), { keys: 1, aliases: 0 });
  assertEquals(byRef(db, "z").merchant_key, "lidl");
});

// protects=a failing first step never takes down categorize and flows; fails_when=a select error throws out of post-sync
Deno.test("a read error logs and returns zeros instead of throwing", async () => {
  const errors = console.error;
  const logged: string[] = [];
  console.error = (m: string) => void logged.push(m);
  const query = { order: () => query, range: () => Promise.resolve({ data: null, error: { message: "boom", code: "57014" } }) };
  const failing = { from: () => ({ select: () => ({ is: () => query }) }) };
  try {
    assertEquals(await fillMerchantKeys(failing, always), { keys: 0, aliases: 0 });
    assertEquals(logged.length, 1);
    assertStringIncludes(logged[0], "57014"); // the read's own error, not a broken stub
  } finally {
    console.error = errors;
  }
});

// protects=a failed alias write is logged by code only and never aborts; fails_when=the message (names) leaks or the step throws
async function logsOf(run: () => Promise<unknown>): Promise<string[]> {
  const errors = console.error;
  const logged: string[] = [];
  console.error = (m: string) => void logged.push(m);
  try {
    await run();
  } finally {
    console.error = errors;
  }
  return logged;
}

Deno.test("a failed duplicate-alias delete logs the count and code only", async () => {
  const db = memoryDb({
    transactions: [],
    merchant_aliases: [alias("Lidl 4521", "A", "2026-01-01"), alias("LIDL 4521 MILANO IT", "a", "2026-06-01")],
  }, "delete");
  assertEquals(await logsOf(() => fillMerchantKeys(db, always)), ["Failed to remove 1 duplicate alias(es): XX000"]);
});

Deno.test("a failed alias key update logs the code only", async () => {
  const db = memoryDb({ transactions: [], merchant_aliases: [alias("Lidl 4521", "A", "2026-01-01")] }, "update");
  assertEquals(await logsOf(() => fillMerchantKeys(db, always)), ["Failed to key an alias: XX000"]);
});

// H256: one unpaged read of every user's aliases, so past PostgREST's 1000-row cap the oldest
// aliases were never keyed.
Deno.test("keys aliases past the first 1000, across users", async () => {
  const aliases = Array.from({ length: 1500 }, (_, i) =>
    alias(`Shop ${i}`, `My shop ${i}`, `2026-01-01T00:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`, { user_id: `u${i % 4}` })
  );
  const db = memoryDb({ transactions: [], merchant_aliases: aliases }, undefined, 1000);
  assertEquals((await fillMerchantKeys(db, always)).aliases, 1500);
  assertEquals(db.tables.merchant_aliases.filter((a) => a.merchant_key === null).length, 0);
});

// H253: the alias delete was an in() list of names; one with a double quote could split into two
// values and delete another alias. Each repeat now goes on its own, matched as one plain value.
Deno.test("a repeated alias whose name has a double quote goes alone, never through an in() list", async () => {
  const db = memoryDb({
    transactions: [],
    merchant_aliases: [
      alias("Lidl", "Lidl", "2026-06-01", { merchant_key: "lidl" }),
      alias("LIDL \"4521\", X", "Lidl", "2026-01-01"),
      alias("LIDL 4521", "Lidl", "2026-01-02"),
      alias("X", "Something else", "2026-01-03"),
    ],
  });
  const lists: unknown[][] = [];
  const spy = onQuery(db, (q) => {
    const original = q.in;
    q.in = (c: string, v: unknown[]) => (lists.push(v), original(c, v));
  });
  await fillMerchantKeys(spy, always);
  assertEquals(lists, []);
  assertEquals(db.tables.merchant_aliases.map((a) => a.source_name).sort(), ["Lidl", "X"]);
});

// Calls `hook` with every new query, so a test can change data while the job runs.
function onQuery(db: ReturnType<typeof memoryDb>, hook: (q: ReturnType<typeof db.from>, table: string) => void) {
  return { ...db, from: (t: string) => {
    const q = db.from(t);
    hook(q, t);
    return q;
  } };
}

// protects=a rename is never lost to paging; fails_when=a row read on two pages counts as a repeat of itself
Deno.test("an alias read on two pages, because a newer one arrived in between, stays", async () => {
  const aliases = Array.from({ length: 1001 }, (_, i) =>
    alias(`Shop ${i}`, `My shop ${i}`, new Date(Date.UTC(2026, 0, 1) - i * 1000).toISOString()));
  const db = memoryDb({ transactions: [], merchant_aliases: aliases }, undefined, 1000);
  let queries = 0;
  const growing = onQuery(db, () => {
    if (++queries === 2) db.tables.merchant_aliases.push(alias("New shop", "New", "2026-06-01"));
  });
  await fillMerchantKeys(growing, always);
  assertEquals(db.tables.merchant_aliases.length, 1002);
  assertEquals(db.tables.merchant_aliases.filter((a) => a.source_name === "Shop 999").length, 1);
});

// protects=a rename for one price is its own rule; fails_when=it is dropped or keyed along with the price-less one
Deno.test("a rename tied to a price stays, next to a price-less one with the same name and text", async () => {
  const db = memoryDb({
    transactions: [],
    merchant_aliases: [
      alias("Lidl 4521", "Lidl", "2026-06-01", { amount: null }),
      alias("Lidl 4521", "Lidl", "2026-01-01", { amount: 9.99 }),
      alias("LIDL 4521 MILANO IT", "Lidl", "2026-01-02", { amount: null }),
      alias("LIDL 4521 MILANO IT", "Lidl", "2026-01-03", { amount: 5 }),
    ],
  });
  await fillMerchantKeys(db, always);
  assertEquals(db.tables.merchant_aliases.map((a) => [a.source_name, a.amount, a.merchant_key]), [
    ["Lidl 4521", null, "lidl"],
    ["Lidl 4521", 9.99, null],
    ["LIDL 4521 MILANO IT", 5, null],
  ]);
});

// protects=the user's latest edit wins; fails_when=the delete goes by name alone
Deno.test("a repeat renamed after it was read stays", async () => {
  const db = memoryDb({
    transactions: [],
    merchant_aliases: [alias("Lidl 4521", "Lidl", "2026-01-01"), alias("LIDL 4521 MILANO IT", "Lidl", "2026-06-01")],
  });
  const edited = onQuery(db, (q) => {
    const original = q.delete;
    q.delete = () => {
      db.tables.merchant_aliases[0].alias = "Corner shop";
      return original();
    };
  });
  await fillMerchantKeys(edited, always);
  assertEquals(db.tables.merchant_aliases.map((a) => a.alias), ["Corner shop", "Lidl"]);
});

// protects=the steps after this one still get their time; fails_when=thousands of repeats are removed one by one past the limit
Deno.test("removing repeats stops when time is up", async () => {
  const db = memoryDb({
    transactions: [],
    merchant_aliases: Array.from({ length: 5 }, (_, i) => alias(`Lidl ${1000 + i}`, "Lidl", `2026-01-0${i + 1}`)),
  });
  let checks = 0;
  await fillMerchantKeys(db, () => ++checks <= 3);
  assertEquals(db.tables.merchant_aliases.length, 3);
});

// protects=one user's repeats never use up the time of the steps after this one; fails_when=a run removes them all, however many
Deno.test("a run removes at most 200 repeats, the next run goes on", async () => {
  const db = memoryDb({
    transactions: [],
    merchant_aliases: Array.from({ length: 251 }, (_, i) => alias(`Lidl ${1000 + i}`, "Lidl", "2026-01-01")),
  });
  await fillMerchantKeys(db, always);
  assertEquals(db.tables.merchant_aliases.length, 51);
  await fillMerchantKeys(db, always);
  assertEquals(db.tables.merchant_aliases.length, 1);
});
