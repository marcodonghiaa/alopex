import { assertEquals } from "jsr:@std/assert@1.0.19";
import { matchTransferPairs, pairKey, type PairRow, pairTransfers } from "./transfer-pairs.ts";
import { memoryDb } from "./memory-db.test-helper.ts";

const day = (offset: number) => new Date(Date.now() - (10 - offset) * 86_400_000).toISOString().slice(0, 10);
const out = (ref: string, offset = 0, over: Partial<PairRow> = {}): PairRow => ({
  user_id: "u1", account_uid: "checking", entry_reference: ref, amount: 500, currency: "EUR",
  credit_debit_indicator: "DBIT", booking_date: day(offset), ...over,
});
const inn = (ref: string, offset = 0, over: Partial<PairRow> = {}) =>
  out(ref, offset, { account_uid: "savings", credit_debit_indicator: "CRDT", ...over });
const refs = (pairs: ReturnType<typeof matchTransferPairs>) => pairs.map((p) => [p.out.entry_reference, p.in.entry_reference]);

Deno.test("pairs an exact debit and credit on two accounts", () => {
  assertEquals(refs(matchTransferPairs([out("o"), inn("i")])), [["o", "i"]]);
});

Deno.test("pairs within 4 days, not 5", () => {
  assertEquals(refs(matchTransferPairs([out("o"), inn("i", 4)])), [["o", "i"]]);
  assertEquals(refs(matchTransferPairs([out("o"), inn("i", 5)])), []);
});

Deno.test("no pair across users, on the same account, in another currency or amount, or the same direction", () => {
  assertEquals(refs(matchTransferPairs([out("o"), inn("i", 0, { user_id: "u2" })])), []);
  assertEquals(refs(matchTransferPairs([out("o"), inn("i", 0, { account_uid: "checking" })])), []);
  assertEquals(refs(matchTransferPairs([out("o"), inn("i", 0, { currency: "USD" })])), []);
  assertEquals(refs(matchTransferPairs([out("o"), inn("i", 0, { amount: 500.01 })])), []);
  assertEquals(refs(matchTransferPairs([out("o"), out("o2", 0, { account_uid: "savings" })])), []);
});

// protects=better no pair than a wrong one; fails_when=a tie picks one side at random
Deno.test("a tie pairs nothing", () => {
  assertEquals(refs(matchTransferPairs([out("o", 2), inn("i1", 1), inn("i2", 3)])), []);
  assertEquals(refs(matchTransferPairs([out("o1", 1), out("o2", 3), inn("i", 2)])), []);
});

Deno.test("one-to-one: the closest date wins and the other rows pair among themselves", () => {
  const rows = [out("o1", 0), out("o2", 3), inn("i1", 1), inn("i2", 4)];
  assertEquals(refs(matchTransferPairs(rows)), [["o1", "i1"], ["o2", "i2"]]);
  assertEquals(refs(matchTransferPairs([out("o1", 0), out("o2", 1), inn("i", 1)])), [["o2", "i"]]);
});

Deno.test("a pair you rejected is never proposed again", () => {
  const o = out("o"), i = inn("i");
  assertEquals(refs(matchTransferPairs([o, i], new Set([pairKey(o, i)]))), []);
});

// protects=a debit stored before the sign fix still finds its credit; fails_when=the minus sign
// puts the two sides in different groups
Deno.test("a debit stored with a minus sign pairs with the positive credit", () => {
  assertEquals(refs(matchTransferPairs([out("o", 0, { amount: -500 }), inn("i")])), [["o", "i"]]);
});

// protects=only machine-decided flows are paired, and a pair marks both sides; fails_when=a row you
// decided, a deleted one or one already paired becomes a suggested transfer
Deno.test("two bank sides are not paired (both already transfers)", () => {
  assertEquals(refs(matchTransferPairs([out("o", 0, { flow_source: "bank" }), inn("i", 0, { flow_source: "bank" })])), []);
  assertEquals(refs(matchTransferPairs([out("o", 0, { flow_source: "bank" }), inn("i", 0, { flow_source: "default" })])), [["o", "i"]]);
});

// protects=a suggestion never outlives its rows (F); fails_when=a pair whose row you edited, or
// whose update never landed, stays suggested, or its leftover 'pair' side stays a transfer
Deno.test("pairTransfers removes suggested pairs whose rows changed and frees the leftover side", async () => {
  const db = memoryDb({
    transfer_pairs: [
      { id: "edited", out_account_uid: "checking", out_ref: "eo", in_account_uid: "savings", in_ref: "ei", status: "suggested" },
      { id: "unmarked", out_account_uid: "checking", out_ref: "uo", in_account_uid: "savings", in_ref: "ui", status: "suggested" },
      { id: "ok", out_account_uid: "checking", out_ref: "ko", in_account_uid: "savings", in_ref: "ki", status: "suggested" },
      { id: "done", out_account_uid: "checking", out_ref: "do", in_account_uid: "savings", in_ref: "di", status: "confirmed" },
    ],
    transactions: [
      { ...out("eo", 0, { amount: 1 }), flow_type: "transfer", flow_source: "pair", deleted_at: null },
      { ...inn("ei", 0, { amount: 1 }), flow_type: "income", flow_source: "user", deleted_at: null },
      { ...out("uo", 0, { amount: 2 }), flow_type: "spend", flow_source: "default", deleted_at: "2026-11-01" },
      { ...inn("ui", 0, { amount: 2 }), flow_type: "transfer", flow_source: "pair", deleted_at: null },
      { ...out("ko", 0, { amount: 3 }), flow_type: "transfer", flow_source: "pair", deleted_at: null },
      { ...inn("ki", 0, { amount: 3 }), flow_type: "transfer", flow_source: "bank", deleted_at: null },
      { ...out("do", 0, { amount: 4 }), flow_type: "transfer", flow_source: "user", deleted_at: null },
      { ...inn("di", 0, { amount: 4 }), flow_type: "transfer", flow_source: "user", deleted_at: null },
    ],
  });
  assertEquals(await pairTransfers(db), 0);
  assertEquals(db.tables.transfer_pairs.map((p) => p.id), ["ok", "done"]);
  const flow = (ref: string) => db.tables.transactions.find((r) => r.entry_reference === ref)!;
  assertEquals([flow("eo").flow_type, flow("eo").flow_source], ["spend", "default"]);
  assertEquals([flow("ui").flow_type, flow("ui").flow_source], ["income", "default"]);
  assertEquals([flow("ei").flow_type, flow("ei").flow_source], ["income", "user"]);
});

// protects=an unexplained credit can still be recognised as your own transfer; fails_when=a waiting
// credit never pairs, an answered one is paired over your answer, or a rejected pair comes back
Deno.test("pairTransfers pairs a waiting credit, but not an answered or a rejected one", async () => {
  const spend = { flow_type: "spend", flow_source: "default", deleted_at: null };
  const waiting = { flow_type: "uncounted", flow_source: "default", resting_flow: "uncounted", credit_answer: null, deleted_at: null };
  const db = memoryDb({
    transfer_pairs: [{ id: "r", out_account_uid: "checking", out_ref: "ro", in_account_uid: "savings", in_ref: "ri", status: "rejected" }],
    transactions: [
      { ...out("wo", 0, { amount: 1 }), ...spend },
      { ...inn("wi", 0, { amount: 1 }), ...waiting },
      { ...out("ao", 0, { amount: 2 }), ...spend },
      { ...inn("ai", 0, { amount: 2 }), ...waiting, flow_type: "income", flow_source: "answer", resting_flow: "income", credit_answer: "salary" },
      { ...out("ro", 0, { amount: 3 }), ...spend },
      { ...inn("ri", 0, { amount: 3 }), ...waiting },
    ],
  });
  assertEquals(await pairTransfers(db), 1);
  assertEquals(db.tables.transactions.map((r) => [r.entry_reference, r.flow_type, r.flow_source]), [
    ["wo", "transfer", "pair"],
    ["wi", "transfer", "pair"],
    ["ao", "spend", "default"],
    ["ai", "income", "answer"],
    ["ro", "spend", "default"],
    ["ri", "uncounted", "default"],
  ]);
});

// protects=a pair that falls apart leaves the credit as it was; fails_when=an unexplained credit
// becomes income, or an answered one loses its answer
Deno.test("a stale pair returns its credit to waiting, or to its answer", async () => {
  const gone = { flow_type: "spend", flow_source: "user", deleted_at: null };
  const paired = { flow_type: "transfer", flow_source: "pair", deleted_at: null };
  const pair = (id: string, o: string, i: string) => ({ id, out_account_uid: "checking", out_ref: o, in_account_uid: "savings", in_ref: i, status: "suggested" });
  const db = memoryDb({
    transfer_pairs: [pair("p1", "wo", "wi"), pair("p2", "ao", "ai")],
    transactions: [
      { ...out("wo", 0, { amount: 1 }), ...gone },
      { ...inn("wi", 0, { amount: 1 }), ...paired, resting_flow: "uncounted", credit_answer: null },
      { ...out("ao", 0, { amount: 2 }), ...gone },
      { ...inn("ai", 0, { amount: 2 }), ...paired, resting_flow: "income", credit_answer: "salary" },
    ],
  });
  assertEquals(await pairTransfers(db), 0);
  const flow = (ref: string) => db.tables.transactions.find((r) => r.entry_reference === ref)!;
  assertEquals([flow("wi").flow_type, flow("wi").flow_source], ["uncounted", "default"]);
  assertEquals([flow("ai").flow_type, flow("ai").flow_source], ["income", "answer"]);
});

Deno.test("pairTransfers suggests the pair and marks both rows, skipping locked and paired rows", async () => {
  const row = (r: PairRow, over = {}) => ({ ...r, flow_type: r.credit_debit_indicator === "DBIT" ? "spend" : "income", flow_source: "default", deleted_at: null, ...over });
  const db = memoryDb({
    transfer_pairs: [
      { id: "p0", out_account_uid: "checking", out_ref: "old-o", in_account_uid: "savings", in_ref: "old-i", status: "suggested" },
      { id: "p1", out_account_uid: "checking", out_ref: "rej-o", in_account_uid: "savings", in_ref: "rej-i", status: "rejected" },
    ],
    transactions: [
      row(out("o", 0)),
      row(inn("i", 1), { flow_type: "transfer", flow_source: "bank" }),
      row(out("mine", 0, { amount: 70 }), { flow_source: "user" }),
      row(out("hist", 0, { amount: 75 }), { flow_source: "legacy" }),
      row(inn("hist-i", 0, { amount: 75 })),
      row(inn("mine-i", 0, { amount: 70 })),
      row(out("gone", 0, { amount: 80 }), { deleted_at: "2026-11-01" }),
      row(inn("gone-i", 0, { amount: 80 })),
      row(out("old-o", 0, { amount: 90 }), { flow_type: "transfer", flow_source: "pair" }),
      row(inn("old-i", 0, { amount: 90 }), { flow_type: "transfer", flow_source: "pair" }),
      row(inn("old-i2", 0, { amount: 90 })),
      row(out("rej-o", 0, { amount: 60 })),
      row(inn("rej-i", 0, { amount: 60 })),
    ],
  });
  assertEquals(await pairTransfers(db), 1);
  const pair = db.tables.transfer_pairs[2];
  assertEquals([pair.user_id, pair.out_ref, pair.in_ref, pair.status], ["u1", "o", "i", "suggested"]);
  const flows = db.tables.transactions.filter((r) => r.flow_type === "transfer").map((r) => [r.entry_reference, r.flow_source]);
  // The bank side was already a transfer and keeps its source; only the default side changes.
  assertEquals(flows, [["o", "pair"], ["i", "bank"], ["old-o", "pair"], ["old-i", "pair"]]);
  assertEquals(db.tables.transfer_pairs.length, 3);
});

Deno.test("pairTransfers does nothing once the time is up", async () => {
  const db = memoryDb({ transactions: [] });
  assertEquals(await pairTransfers(db, () => false), 0);
});

// A stored row as the sync leaves it: its flow comes from the direction.
const stored = (r: PairRow, over = {}) => ({
  ...r, flow_type: r.credit_debit_indicator === "DBIT" ? "spend" : "income", flow_source: "default", deleted_at: null, ...over,
});
const byRule = { flow_type: "transfer", flow_source: "rule" };
const flowsOf = (db: ReturnType<typeof memoryDb>) =>
  Object.fromEntries(db.tables.transactions.map((r) => [r.entry_reference, `${r.flow_type}/${r.flow_source}`]));

// protects=a debit whose credit your rule already marked as transfer stops counting as spending;
// fails_when=rule credits are not candidates, or pairing rewrites the row your rule decided
Deno.test("a debit pairs with a credit a rule marked as transfer, and only the debit changes", async () => {
  const db = memoryDb({ transactions: [stored(out("o")), stored(inn("i", 2), byRule)], transfer_pairs: [] });
  assertEquals(await pairTransfers(db), 1);
  assertEquals(db.tables.transfer_pairs.map((p) => [p.out_ref, p.in_ref, p.status]), [["o", "i", "suggested"]]);
  assertEquals(flowsOf(db), { o: "transfer/pair", i: "transfer/rule" });
});

// protects=a rule's row is only ever the credit of an ordinary debit; fails_when=two rows already
// decided are paired, a rule debit is paired, or a rule that says income is read as a transfer
Deno.test("no pair for rule with rule, rule with bank, a rule debit, or a rule that says income", async () => {
  const bank = { flow_type: "transfer", flow_source: "bank" };
  const db = memoryDb({
    transactions: [
      stored(out("rr-o", 0, { amount: 11 }), byRule), stored(inn("rr-i", 0, { amount: 11 }), byRule),
      stored(out("br-o", 0, { amount: 12 }), bank), stored(inn("br-i", 0, { amount: 12 }), byRule),
      stored(out("rb-o", 0, { amount: 13 }), byRule), stored(inn("rb-i", 0, { amount: 13 }), bank),
      stored(out("rd-o", 0, { amount: 14 }), byRule), stored(inn("rd-i", 0, { amount: 14 })),
      stored(out("inc-o", 0, { amount: 15 })), stored(inn("inc-i", 0, { amount: 15 }), { flow_source: "rule" }),
    ],
    transfer_pairs: [],
  });
  assertEquals(await pairTransfers(db), 0);
  assertEquals(db.tables.transfer_pairs, []);
});

// protects=better no pair than a wrong one; fails_when=a rule credit wins over an equally close one
Deno.test("a rule credit and an ordinary credit equally close to a debit are a tie", async () => {
  const db = memoryDb({ transactions: [stored(out("o", 2)), stored(inn("i1", 1), byRule), stored(inn("i2", 3))], transfer_pairs: [] });
  assertEquals(await pairTransfers(db), 0);
});

const suggestedPair = (ref: string) => ({
  id: ref, out_account_uid: "checking", out_ref: `${ref}-o`, in_account_uid: "savings", in_ref: `${ref}-i`, status: "suggested",
});

// protects=a suggestion on a rule's credit stays until you answer it; fails_when=the next sync calls
// the pair stale, removes it and proposes it again
Deno.test("a suggested pair with a rule credit survives the next run", async () => {
  const db = memoryDb({ transactions: [stored(out("o")), stored(inn("i"), byRule)], transfer_pairs: [] });
  await pairTransfers(db);
  const [first] = db.tables.transfer_pairs;
  assertEquals(await pairTransfers(db), 0);
  assertEquals(db.tables.transfer_pairs, [first]);
  assertEquals(flowsOf(db), { o: "transfer/pair", i: "transfer/rule" });
});

// protects=a suggestion never outlives its rows; fails_when=a rule side counts as live although the
// rule changed its mind, or on the debit side, or without a debit that pairing marked
Deno.test("a pair with a rule side is stale unless a paired debit meets a rule's transfer credit", async () => {
  const pairSide = { flow_type: "transfer", flow_source: "pair" };
  const db = memoryDb({
    transactions: [
      stored(out("a-o", 0, { amount: 21 }), pairSide), stored(inn("a-i", 0, { amount: 21 }), { flow_source: "rule" }),
      stored(out("b-o", 0, { amount: 22 }), byRule), stored(inn("b-i", 0, { amount: 22 }), pairSide),
      stored(out("c-o", 0, { amount: 23 }), { flow_type: "transfer", flow_source: "bank" }), stored(inn("c-i", 0, { amount: 23 }), byRule),
    ],
    transfer_pairs: [suggestedPair("a"), suggestedPair("b"), suggestedPair("c")],
  });
  assertEquals(await pairTransfers(db), 0);
  assertEquals(db.tables.transfer_pairs, []);
  assertEquals(flowsOf(db), {
    "a-o": "spend/default", "a-i": "income/rule", "b-o": "transfer/rule", "b-i": "income/default", "c-o": "transfer/bank", "c-i": "transfer/rule",
  });
});

// day(-110) is 120 days ago: outside the normal 90-day lookback.
const recheck = (id: number, r: PairRow) => ({ id, account_uid: r.account_uid, entry_reference: r.entry_reference, booking_date: r.booking_date });

// protects=a debit whose sign was corrected finds its transfer however old it is, once; fails_when=
// the 90-day lookback applies to it, or the longer look also pairs old rows nobody asked about
Deno.test("a corrected debit is checked once past the 90 days, other old rows are not", async () => {
  const fixed = out("fixed", -110), old = out("old", -108, { amount: 40 });
  const db = memoryDb({
    transactions: [stored(fixed), stored(inn("i", -108), byRule), stored(old), stored(inn("old-i", -108, { amount: 40 }))],
    transfer_pairs: [], transfer_pair_rechecks: [recheck(1, fixed)],
  });
  assertEquals(await pairTransfers(db), 1);
  assertEquals(flowsOf(db), { fixed: "transfer/pair", i: "transfer/rule", old: "spend/default", "old-i": "income/default" });
  assertEquals(db.tables.transfer_pair_rechecks, []);
  assertEquals(await pairTransfers(db), 0);
  assertEquals(db.tables.transfer_pairs.length, 1);
});

// protects=better no pair than a wrong one, also in the one-time check; fails_when=the other old
// debit that fits the same credit is not looked at, or the check repeats forever without a match
Deno.test("an old uncorrected debit that fits as well makes a tie, and the check still ends", async () => {
  const fixed = out("fixed", -102);
  const db = memoryDb({
    transactions: [stored(fixed), stored(inn("i", -106), byRule), stored(out("rival", -110))],
    transfer_pairs: [], transfer_pair_rechecks: [recheck(1, fixed)],
  });
  assertEquals(await pairTransfers(db), 0);
  assertEquals(db.tables.transfer_pair_rechecks, []);
});

// protects=pairing works between the function deploy and the database push; fails_when=the missing
// re-check table stops the whole step
Deno.test("without the re-check table the normal pairing still runs", async () => {
  const db = memoryDb({ transactions: [stored(out("o")), stored(inn("i"))], transfer_pairs: [] });
  const missing = { select: () => missing, order: () => missing, range: () => Promise.resolve({ data: null, error: { code: "PGRST205" } }) };
  const withoutTable = { from: (table: string) => table === "transfer_pair_rechecks" ? missing : db.from(table) };
  assertEquals(await pairTransfers(withoutTable), 1);
});

// protects=the one-time check is not lost to a passing error; fails_when=its list is cleared although
// the pair or the debit was not saved
Deno.test("the one-time check stays for the next run when saving fails", async () => {
  const fixed = out("fixed", -110);
  const tables = () => ({
    transactions: [stored(fixed), stored(inn("i", -110), byRule)],
    transfer_pairs: [], transfer_pair_rechecks: [recheck(1, fixed)],
  });
  const noUpdate = memoryDb(tables(), "update");
  await pairTransfers(noUpdate);
  assertEquals(noUpdate.tables.transfer_pair_rechecks.length, 1);

  const db = memoryDb(tables());
  const failing = { insert: () => Promise.resolve({ error: { code: "XX000" } }) };
  const noInsert = { from: (table: string) => table === "transfer_pairs" ? { ...db.from(table), ...failing } : db.from(table) };
  assertEquals(await pairTransfers(noInsert), 0);
  assertEquals(db.tables.transfer_pair_rechecks.length, 1);
  // The next run, without the error, finds it.
  assertEquals(await pairTransfers(db), 1);
  assertEquals(db.tables.transfer_pair_rechecks, []);
});
