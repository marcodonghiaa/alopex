// Each transaction's flow_type is 'spend', 'income', 'transfer' or 'uncounted' (a credit the bank
// says nothing about, waiting for your answer: in the balance, out of income),
// and flow_source says who decided it. Deterministic, no AI. For a row without a flow, first wins:
// your rule (category_rules.set_flow_type), the Transfer category from your rules or past choices
// (category_source 'rule'), a counterparty that is one of your own accounts, the bank's code
// (EXCHANGE: currency conversion, TOPUP: funding a wallet from your own account; every other code,
// TRANSFER included, is used for P2P payments to friends), then the direction, or 'uncounted' for
// an unexplained credit. A credit you answered (credit_answer) follows your answer before all of these.
// Recent 'default' rows are looked at again: a rule or category that came later (or the Node
// sync filling the flow first) still applies. So are recent rule transfers, once no rule or
// Transfer category holds them any more. Rows you decided ('user', 'answer', 'legacy') are never read.
// Then refunds are paired.
import { applyGroupedUpdates, type Db, fetchByRefs, readPages } from "./batch-update.ts";
import { errorTag } from "./log-safe.ts";
import { matchRefunds, type RefundRow, WINDOW_DAYS } from "./refunds.ts";
import { fetchRules, matchRule, type Rule } from "./rules.ts";
import { daysAgo } from "./today.ts";

export const BATCH_SIZE = 200;
const TRANSFER_CODES = new Set(["EXCHANGE", "TOPUP"]);
const RERESOLVE_DAYS = 90;
// resting_flow is an SQL function read as a column (PostgREST computed field): the flow a row has when
// nothing decided it. It lives in the database only, shared with the CSV matcher and the answers.
const FLOW_COLUMNS =
  "user_id, entry_reference, account_uid, bank_transaction_code, credit_debit_indicator, own_counterparty, creditor_name, remittance_info, category, category_source, resting_flow, credit_answer";

type FlowRow = {
  user_id?: string;
  account_uid: string;
  entry_reference: string;
  bank_transaction_code?: string | null;
  credit_debit_indicator: string;
  own_counterparty?: boolean | null;
  creditor_name?: string | null;
  remittance_info?: string | null;
  category?: string | null;
  category_source?: string | null;
  resting_flow?: string | null;
  credit_answer?: string | null;
};
type FlowRule = Rule & { set_flow_type: string };

const direction = (row: Pick<FlowRow, "credit_debit_indicator">) => (row.credit_debit_indicator === "DBIT" ? "spend" : "income");

// Where a row falls back to when nothing else decides: your answer about the credit, else its
// direction, else 'uncounted' for a credit the bank says nothing about.
export function atRest(row: Pick<FlowRow, "credit_debit_indicator" | "resting_flow" | "credit_answer">): { flow_type: string; flow_source: string } {
  return { flow_type: row.resting_flow ?? direction(row), flow_source: row.credit_answer ? "answer" : "default" };
}

// A rule's 'spend' or 'income' means "not a transfer": the row keeps its direction.
export function resolveFlow(row: FlowRow, rules: FlowRule[] = []): { flow_type: string; flow_source: string } {
  if (row.credit_answer) return atRest(row);
  const rule = rules.find((r) => matchRule(row, r));
  if (rule) return { flow_type: rule.set_flow_type === "transfer" ? "transfer" : direction(row), flow_source: "rule" };
  if (row.category === "Transfer" && row.category_source === "rule") return { flow_type: "transfer", flow_source: "rule" };
  if (row.own_counterparty === true) return { flow_type: "transfer", flow_source: "own_account" };
  if (TRANSFER_CODES.has(row.bank_transaction_code ?? "")) return { flow_type: "transfer", flow_source: "bank" };
  return atRest(row);
}

// Classifies batches until none is left or the time is up. The same batch coming back means its
// updates didn't land (applyGroupedUpdates only logs a failure): stop instead of looping.
export async function classifyAll<T extends { account_uid: string; entry_reference: string }>(
  fetchBatch: () => Promise<T[]>,
  applyBatch: (rows: T[]) => Promise<unknown>,
  timeLeft: () => boolean = () => true,
) {
  let total = 0;
  let stuck = false;
  let lastKey = null;
  while (timeLeft()) {
    const rows = await fetchBatch();
    if (rows.length === 0) break;
    const key = rows.map((r) => `${r.account_uid}:${r.entry_reference}`).join();
    if (key === lastKey) {
      console.error(`${rows.length} transaction(s) could not be classified; stopping.`);
      stuck = true;
      break;
    }
    lastKey = key;
    await applyBatch(rows);
    total += rows.length;
    if (rows.length < BATCH_SIZE) break;
  }
  return { total, stuck };
}

// Recent rows that took the direction by default, but where something stronger now applies; and
// rule transfers whose reason is gone (you changed the Transfer category back, or the rule went).
// Credits not counted yet are read with no date limit: they can wait for months, and a name, rule
// or category that comes later still releases them.
const RERESOLVE = [
  { source: "default", types: ["spend", "income"], days: RERESOLVE_DAYS },
  { source: "rule", types: ["transfer"], days: RERESOLVE_DAYS },
  { source: "default", types: ["uncounted"], days: null },
];
async function reresolveDefaults(db: Db, rules: FlowRule[], timeLeft: () => boolean): Promise<number> {
  if (!timeLeft()) return 0;
  const rows: (FlowRow & { flow_type: string; flow_source: string })[] = [];
  // ponytail: 90 days of one person's default rows, a few pages; read first, then update.
  for (const { source, types, days } of RERESOLVE) {
    rows.push(
      ...await readPages<(typeof rows)[number]>((from, to) => {
        const q = db
          .from("transactions")
          .select(`${FLOW_COLUMNS}, flow_type, flow_source`)
          .eq("flow_source", source)
          .in("flow_type", types)
          .is("deleted_at", null);
        return (days ? q.gte("booking_date", daysAgo(days)) : q)
          .order("account_uid")
          .order("entry_reference")
          .range(from, to);
      }),
    );
  }
  const items = rows
    .map((row) => ({ row, update: resolveFlow(row, rules) }))
    .filter(({ row, update }) => update.flow_source !== row.flow_source || update.flow_type !== row.flow_type)
    .map(({ row, update }) => ({
      account_uid: row.account_uid,
      entry_reference: row.entry_reference,
      update,
      guardColumn: "flow_source",
      guardIn: [row.flow_source],
      alsoIn: ["flow_type", [row.flow_type]] as [string, string[]],
    }));
  await applyGroupedUpdates(db, items);
  return items.length;
}

export async function classifyFlows(db: Db, timeLeft: () => boolean = () => true) {
  const rules = await fetchRules<FlowRule>(db, "set_flow_type");
  const result = await classifyAll<FlowRow>(
    async () => {
      const { data, error } = await db
        .from("transactions")
        .select(FLOW_COLUMNS)
        .is("flow_type", null)
        .limit(BATCH_SIZE);
      if (error) throw error;
      return data;
    },
    (rows) =>
      applyGroupedUpdates(
        db,
        rows.map((row) => ({
          account_uid: row.account_uid,
          entry_reference: row.entry_reference,
          update: resolveFlow(row, rules),
          guardColumn: "flow_type",
        })),
      ),
    timeLeft,
  );
  return { ...result, reresolved: await reresolveDefaults(db, rules, timeLeft) };
}

// Flows refund pairing may change: the direction by default, a rule's "not a transfer" (it keeps
// the direction), and flows set before flow_source existed (legacy). A flow you set by hand is
// never touched, so moving a wrong pair back to spend sticks.
const REFUND_SOURCES = ["default", "rule", "legacy"];

const REFUND_SINCE = () => daysAgo(2 * WINDOW_DAYS);
const keyOf = (r: { account_uid: string; entry_reference: string }) => `${r.account_uid}|${r.entry_reference}`;

// Reads every page of a query in primary-key order (pages never overlap), deduped by key: a write
// from elsewhere during the read can shift a row into the next page.
async function readAll<T extends { account_uid: string; entry_reference: string }>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  return [...new Map((await readPages(page)).map((r) => [keyOf(r), r])).values()];
}

// Rows still counted as spend/income, recent enough to hold either side of a refund pair.
// ponytail: no time budget inside, fine for one person's 180 days (a few pages); pass timeLeft
// and skip refunds for the run if it ever gets near the 150 s wall clock.
function fetchRefundCandidates(db: Db): Promise<RefundRow[]> {
  return readAll<RefundRow>((from, to) =>
    db
      .from("transactions")
      .select("entry_reference, account_uid, amount, currency, credit_debit_indicator, creditor_name, remittance_info, booking_date, refund_of")
      .in("flow_type", ["spend", "income"])
      .in("flow_source", REFUND_SOURCES)
      .is("deleted_at", null)
      .gte("booking_date", REFUND_SINCE())
      .order("account_uid")
      .order("entry_reference")
      .range(from, to)
  );
}

type PairSide = { account_uid: string; entry_reference: string; credit_debit_indicator: string; refund_of: string | null; flow_type: string; flow_source: string | null; deleted_at: string | null; resting_flow?: string | null; credit_answer?: string | null };
const SIDE_COLUMNS = "account_uid, entry_reference, credit_debit_indicator, refund_of, flow_type, flow_source, deleted_at, resting_flow, credit_answer";

// A pair can end up half applied: one of its two writes failed, or you moved or deleted one side.
// The other side would stay 'refunded' for good (nothing reads 'refunded' rows), off by its amount.
// Credits first: finish the pair when the charge is still plain spend, else count the credit as
// income again (or put it back to its answer, or to not counted yet), keeping refund_of so it can only re-pair with that same charge (never with last
// month's identical one). Then a charge no live 'refunded' credit points to counts as spend again,
// and pairs anew below. Only rows in REFUND_SOURCES change; the window is safe for charges since
// their refund lands after them, and a credit looks its charge up by key, with no date limit.
async function repairHalfPairs(db: Db): Promise<number> {
  const refunded = await readAll<PairSide>((from, to) =>
    db
      .from("transactions")
      .select(SIDE_COLUMNS)
      .eq("flow_type", "refunded")
      .is("deleted_at", null)
      .gte("booking_date", REFUND_SINCE())
      .order("account_uid")
      .order("entry_reference")
      .range(from, to)
  );
  const credits = refunded.filter((r) => r.credit_debit_indicator === "CRDT");
  const charges = new Map<string, PairSide>();
  const byAccount = new Map<string, string[]>();
  for (const c of credits) if (c.refund_of) byAccount.set(c.account_uid, [...(byAccount.get(c.account_uid) ?? []), c.refund_of]);
  // A lookup that fails skips that account's repair this run (counted, logged) instead of stopping
  // refunds for every user; its rows aren't touched blind.
  const skipped = new Set<string>();
  for (const [account_uid, refs] of byAccount) {
    try {
      for (const r of await fetchByRefs<PairSide>(db, SIDE_COLUMNS, account_uid, refs)) charges.set(keyOf(r), r);
    } catch (error) {
      console.error(`Refund repair skipped one account: ${errorTag(error)}`);
      skipped.add(account_uid);
    }
  }

  const fixable = (r: PairSide) => REFUND_SOURCES.includes(r.flow_source ?? "");
  const items = [];
  const liveCredits = new Set<string>(); // "account|charge ref" of credits still paired
  for (const c of credits) {
    if (skipped.has(c.account_uid)) continue;
    const charge = c.refund_of ? charges.get(keyOf({ account_uid: c.account_uid, entry_reference: c.refund_of })) : undefined;
    const live = charge && !charge.deleted_at;
    if (live && charge.flow_type === "refunded") liveCredits.add(keyOf(charge));
    else if (live && charge.flow_type === "spend" && fixable(charge)) {
      liveCredits.add(keyOf(charge));
      items.push({ ...charge, update: { flow_type: "refunded" }, guardColumn: "flow_source", guardIn: REFUND_SOURCES, alsoIn: ["flow_type", ["spend"]] as [string, string[]] });
    } else if (fixable(c)) {
      const rest = atRest(c);
      const update = rest.flow_type === "income" && rest.flow_source === "default" ? { flow_type: "income" } : rest;
      items.push({ ...c, update, guardColumn: "flow_source", guardIn: REFUND_SOURCES, alsoIn: ["flow_type", ["refunded"]] as [string, string[]] });
    }
  }
  for (const d of refunded) {
    if (d.credit_debit_indicator !== "DBIT" || skipped.has(d.account_uid) || liveCredits.has(keyOf(d)) || !fixable(d)) continue;
    items.push({ ...d, update: { flow_type: "spend" }, guardColumn: "flow_source", guardIn: REFUND_SOURCES, alsoIn: ["flow_type", ["refunded"]] as [string, string[]] });
  }
  return skipped.size + await applyGroupedUpdates(db, items);
}

// Both sides of a pair become 'refunded' (excluded from spend and income); the credit remembers
// which charge it reverses. failed counts update statements that errored (they are only logged).
export async function markRefunds(db: Db): Promise<{ pairs: number; failed: number }> {
  let failed = await repairHalfPairs(db);
  const pairs = matchRefunds(await fetchRefundCandidates(db));
  // Both guards: a flow you set, or a rule that made the row a transfer, since the read wins.
  const guard = { guardColumn: "flow_source", guardIn: REFUND_SOURCES, alsoIn: ["flow_type", ["spend", "income"]] as [string, string[]] };
  failed += await applyGroupedUpdates(
    db,
    pairs.flatMap(({ debit, credit }) => [
      { ...debit, update: { flow_type: "refunded" }, ...guard },
      { ...credit, update: { flow_type: "refunded", refund_of: debit.entry_reference }, ...guard },
    ]),
  );
  return { pairs: pairs.length, failed };
}
