// Money moved between two of your own accounts shows up twice: a debit on one, the same amount
// credited on the other. Banks often send no IBAN to recognise it (own_counterparty), so this
// step pairs the two sides and marks both as a suggested transfer (flow_source 'pair') that you
// confirm or reject in the dashboard (resolve_transfer_pair). Only rows whose flow came from the
// direction ('default'), credits not counted yet included, are changed; a 'bank' row (TOPUP, EXCHANGE: already a transfer) can be the
// other side, so its counterpart stops counting too. So can a credit one of your rules marked as
// transfer, for a 'default' debit. Yours, legacy, other rule and own-account rows stay out of it.
// Better no pair than a wrong one: any tie skips the rows involved. A suggested pair whose rows
// changed since (you edited one, or the update never landed) is removed again.
import { applyGroupedUpdates, type Db, fetchByRefs, readPages } from "./batch-update.ts";
import { atRest } from "./flow.ts";
import { daysAgo } from "./today.ts";
import { errorTag } from "./log-safe.ts";

const PAIR_WINDOW_DAYS = 4;
const LOOKBACK_DAYS = 90;
const DAY_MS = 86_400_000;

export interface PairRow {
  user_id: string;
  account_uid: string;
  entry_reference: string;
  amount: number;
  currency: string;
  credit_debit_indicator: string;
  booking_date: string;
  flow_type?: string | null;
  flow_source?: string | null;
}
type Pair = { out: PairRow; in: PairRow };

type SideRef = { account_uid: string; entry_reference: string };
const sideKey = (r: SideRef) => `${r.account_uid}:${r.entry_reference}`;
export const pairKey = (out: SideRef, inn: SideRef) => `${sideKey(out)}>${sideKey(inn)}`;

const days = (a: PairRow, b: PairRow) => Math.abs(Date.parse(a.booking_date) - Date.parse(b.booking_date)) / DAY_MS;

// Same user, currency and amount (whatever its sign): the bucket. Two bank sides add nothing (both already transfers).
const bucketOf = (r: PairRow) => `${r.user_id}|${r.currency}|${Math.abs(Number(r.amount))}`;
// A rule row is only ever the credit, already marked transfer, of a debit nobody decided yet.
const sourcesFit = (d: PairRow, c: PairRow) => {
  if (d.flow_source === "rule") return false;
  if (c.flow_source === "rule") return c.flow_type === "transfer" && d.flow_source === "default";
  return !(d.flow_source === "bank" && c.flow_source === "bank");
};
const matches = (d: PairRow, c: PairRow) =>
  d.account_uid !== c.account_uid &&
  sourcesFit(d, c) &&
  days(d, c) <= PAIR_WINDOW_DAYS;

// One-to-one: a debit and a credit pair when each is the other's single closest match. A row whose
// closest matches tie is ambiguous: neither it nor those matches are paired. Rows left after a
// round are looked at again without the rows already decided.
// rejectedKeys: pairKey of pairs you rejected, never proposed again.
export function matchTransferPairs(rows: PairRow[], rejectedKeys: Set<string> = new Set()): Pair[] {
  let edges: Array<{ d: PairRow; c: PairRow; dist: number }> = [];
  for (const bucket of Map.groupBy(rows, bucketOf).values()) {
    const debits = bucket.filter((r) => r.credit_debit_indicator === "DBIT");
    const credits = bucket.filter((r) => r.credit_debit_indicator === "CRDT");
    for (const d of debits) {
      for (const c of credits) if (matches(d, c) && !rejectedKeys.has(pairKey(d, c))) edges.push({ d, c, dist: days(d, c) });
    }
  }
  const pairs: Pair[] = [];
  while (edges.length > 0) {
    // Each row's closest distance and how many matches share it.
    const best = new Map<PairRow, { dist: number; n: number }>();
    for (const e of edges) {
      for (const r of [e.d, e.c]) {
        const b = best.get(r);
        if (!b || e.dist < b.dist) best.set(r, { dist: e.dist, n: 1 });
        else if (e.dist === b.dist) b.n++;
      }
    }
    // A tie skips the row and every match it ties between, for good.
    const done = new Set<PairRow>();
    for (const e of edges) {
      for (const [r, other] of [[e.d, e.c], [e.c, e.d]]) {
        const b = best.get(r)!;
        if (b.n > 1 && e.dist === b.dist) done.add(r).add(other);
      }
    }
    for (const e of edges) {
      const bd = best.get(e.d)!, bc = best.get(e.c)!;
      if (bd.n === 1 && bc.n === 1 && e.dist === bd.dist && e.dist === bc.dist) {
        pairs.push({ out: e.d, in: e.c });
        done.add(e.d).add(e.c);
      }
    }
    if (done.size === 0) break;
    edges = edges.filter((e) => !done.has(e.d) && !done.has(e.c));
  }
  return pairs;
}

function fetchCandidates(db: Db, since: string): Promise<PairRow[]> {
  return readPages((from, to) =>
    db
      .from("transactions")
      .select("user_id, account_uid, entry_reference, amount, currency, credit_debit_indicator, booking_date, flow_type, flow_source")
      .in("flow_type", ["spend", "income", "uncounted", "transfer"]) // 'default' is the first three, 'bank' transfer
      .in("flow_source", ["default", "bank", "rule"]) // sourcesFit says which rule rows count
      .is("deleted_at", null)
      .gte("booking_date", since)
      .order("account_uid")
      .order("entry_reference")
      .range(from, to)
  );
}

// Debits stored with a minus sign until the 20270211000000 migration corrected them. They never had
// a chance to pair, so each is looked at once without the 90-day limit; then its line here is deleted.
type Recheck = { id: number; account_uid: string; entry_reference: string; booking_date: string };

// Without the list (the table comes with a migration pushed after this function) pairing runs as usual.
async function fetchRechecks(db: Db): Promise<Recheck[]> {
  try {
    return await readPages<Recheck>((from, to) =>
      db.from("transfer_pair_rechecks").select("id, account_uid, entry_reference, booking_date").order("id").range(from, to)
    );
  } catch (error) {
    console.error(`Transfer re-checks not read: ${errorTag(error)}`);
    return [];
  }
}

async function deleteRechecks(db: Db, rechecks: Recheck[]): Promise<void> {
  for (let i = 0; i < rechecks.length; i += 200) {
    const { error } = await db.from("transfer_pair_rechecks").delete().in("id", rechecks.slice(i, i + 200).map((r) => r.id));
    if (error) console.error(`Transfer re-checks not removed: ${errorTag(error)}`);
  }
}

// Two windows before the oldest debit: its credit can be one window away, and another debit that
// fits that credit (a tie) one more.
const recheckSince = (rechecks: Recheck[]) => {
  const oldest = Math.min(...rechecks.map((r) => Date.parse(r.booking_date)));
  return new Date(Math.max(0, oldest - 2 * PAIR_WINDOW_DAYS * DAY_MS)).toISOString().slice(0, 10);
};

type PairRecord = { id: string; out_account_uid: string; out_ref: string; in_account_uid: string; in_ref: string; status: string };

// ponytail: reads every pair ever made; a handful per month for one person.
function fetchPairs(db: Db): Promise<PairRecord[]> {
  return readPages((from, to) =>
    db.from("transfer_pairs").select("id, out_account_uid, out_ref, in_account_uid, in_ref, status").order("id").range(from, to)
  );
}

type Side = { account_uid: string; entry_reference: string; credit_debit_indicator: string; flow_type: string | null; flow_source: string | null; deleted_at: string | null; resting_flow?: string | null; credit_answer?: string | null };
const LIVE_SIDE = ["pair", "bank"];

// Suggested pairs whose rows are no longer both as pairing left them are deleted; a side still
// 'pair' goes back to its direction ('default'), to be paired or re-resolved again. A credit goes
// back to not counted yet when nothing explains it, or to your answer when you gave one.
async function dropStalePairs(db: Db, pairs: PairRecord[]): Promise<PairRecord[]> {
  const suggested = pairs.filter((p) => p.status === "suggested");
  const sides = new Map<string, Side>();
  for (const [account, refs] of Map.groupBy(suggested.flatMap((p) => [[p.out_account_uid, p.out_ref], [p.in_account_uid, p.in_ref]]), ([a]) => a)) {
    const columns = "account_uid, entry_reference, credit_debit_indicator, flow_type, flow_source, deleted_at, resting_flow, credit_answer";
    for (const r of await fetchByRefs<Side>(db, columns, account, refs.map(([, r]) => r))) sides.set(sideKey(r), r);
  }
  const sidesOf = (p: PairRecord) => [sides.get(`${p.out_account_uid}:${p.out_ref}`), sides.get(`${p.in_account_uid}:${p.in_ref}`)];
  const live = (s?: Side) => !!s && !s.deleted_at && LIVE_SIDE.includes(s.flow_source ?? "");
  // A rule's transfer credit is live too, as long as pairing still holds the debit (resolve_transfer_pair agrees).
  const ruleCredit = (out?: Side, inn?: Side) =>
    out?.flow_source === "pair" && !!inn && !inn.deleted_at && inn.flow_source === "rule" && inn.flow_type === "transfer";
  const stale = suggested.filter((p) => {
    const [out, inn] = sidesOf(p);
    return !(live(out) && (live(inn) || ruleCredit(out, inn)));
  });
  if (stale.length === 0) return pairs;
  const { error } = await db.from("transfer_pairs").delete().in("id", stale.map((p) => p.id));
  if (error) {
    console.error(`Stale transfer pairs not removed: ${errorTag(error)}`);
    return pairs;
  }
  await applyGroupedUpdates(
    db,
    stale.flatMap(sidesOf).filter((s): s is Side => s?.flow_source === "pair").map((s) => ({
      account_uid: s.account_uid,
      entry_reference: s.entry_reference,
      update: atRest(s),
      guardColumn: "flow_source",
      guardIn: ["pair"],
    })),
  );
  const gone = new Set(stale);
  return pairs.filter((p) => !gone.has(p));
}

// Pairs this run's candidates and marks the default sides. Returns how many pairs were suggested.
export async function pairTransfers(db: Db, timeLeft: () => boolean = () => true): Promise<number> {
  if (!timeLeft()) return 0;
  const existing = await dropStalePairs(db, await fetchPairs(db));
  const taken = new Set<string>();
  const rejected = new Set<string>();
  for (const p of existing) {
    const out = { account_uid: p.out_account_uid, entry_reference: p.out_ref };
    const inn = { account_uid: p.in_account_uid, entry_reference: p.in_ref };
    if (p.status === "rejected") rejected.add(pairKey(out, inn));
    else taken.add(sideKey(out)).add(sideKey(inn));
  }
  const rechecks = await fetchRechecks(db);
  const recent = daysAgo(LOOKBACK_DAYS);
  const since = rechecks.length > 0 ? [recent, recheckSince(rechecks)].sort()[0] : recent;
  const candidates = (await fetchCandidates(db, since)).filter((r) => !taken.has(sideKey(r)));
  const recheckKeys = new Set(rechecks.map(sideKey));
  // Older rows are read only to see ties: a pair needs a re-checked debit or two recent rows.
  const pairs = matchTransferPairs(candidates, rejected).filter((p) =>
    recheckKeys.has(sideKey(p.out)) || (p.out.booking_date >= recent && p.in.booking_date >= recent)
  );
  const marked: Pair[] = [];
  for (const pair of pairs) {
    // One insert per pair: a side another run just paired fails alone (unique index).
    const { error } = await db.from("transfer_pairs").insert({
      user_id: pair.out.user_id,
      out_account_uid: pair.out.account_uid,
      out_ref: pair.out.entry_reference,
      in_account_uid: pair.in.account_uid,
      in_ref: pair.in.entry_reference,
      status: "suggested",
    });
    if (error) console.error(`Transfer pair not saved: ${errorTag(error)}`);
    else marked.push(pair);
  }
  const failed = await applyGroupedUpdates(
    db,
    marked.flatMap((p) =>
      [p.out, p.in].map((r) => ({
        account_uid: r.account_uid,
        entry_reference: r.entry_reference,
        update: { flow_type: "transfer", flow_source: "pair" },
        guardColumn: "flow_source",
        guardIn: ["default"], // a bank side is already a transfer and keeps its source
      }))
    ),
  );
  // Something was not saved: keep the list, so the next run checks again.
  if (failed === 0 && marked.length === pairs.length) await deleteRechecks(db, rechecks);
  return marked.length;
}
