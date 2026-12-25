// Fills merchant_key where it is missing (rows from before the sync wrote it, or whose
// creditor_name changed) and drops aliases that repeat the newest alias text for their key.
// Setting the key is all it writes: the database's alias trigger then names the row
// (apply_merchant_alias, migration 20270112000000), so the alias is chosen in one place.
// Aggregator keys (PayPal, Apple, Google) span unrelated payees: rows store them, and aliases
// named after them stay unkeyed and are never merged.
import { applyGroupedUpdates, type Db, PAGE_SIZE, readPages } from "./batch-update.ts";
import { errorTag } from "./log-safe.ts";
import { normalizeMerchant } from "./merchant-key.ts";

// Repeats go one request at a time, and one user can have thousands: the steps after this need the time.
const MAX_DELETES = 200;

type Alias = { user_id: string; source_name: string; alias: string; merchant_key: string | null; created_at: string };
type TxRow = { account_uid: string; entry_reference: string; creditor_name: string };

// Keys the unkeyed aliases and drops exact repeats; returns how many it keyed.
// Renames tied to a price are separate rules, matched by name and price: never keyed or dropped here.
async function keyAliases(db: Db, timeLeft: () => boolean): Promise<number> {
  // Every page, every user's (H256): one read stopped at PostgREST's 1000-row cap.
  const data = await readPages<Alias>((from, to) =>
    db
      .from("merchant_aliases")
      .select("user_id, source_name, alias, merchant_key, created_at")
      .is("amount", null)
      .order("created_at", { ascending: false })
      .order("user_id")
      .order("source_name")
      .range(from, to)
  );

  const byKey = new Map<string, Alias>();
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const losers: Alias[] = [];
  const seen = new Set<string>();
  const toKey: Alias[] = [];
  for (const a of data) {
    // A rename saved during the read shifts a row onto the next page too: count it once, or it
    // would look like a repeat of itself and be deleted.
    const row = `${a.user_id}|${a.source_name}`;
    if (seen.has(row)) continue;
    seen.add(row);
    const n = normalizeMerchant(a.source_name);
    const key = a.merchant_key ?? (n.aggregator ? null : n.key);
    if (!key || n.aggregator) continue;
    const id = `${a.user_id}|${key}`;
    const newest = byKey.get(id);
    // Only an exact repeat of the newest text is redundant; a different alias is the user's and stays.
    if (newest && same(newest.alias, a.alias)) losers.push(a);
    else {
      if (!newest) byKey.set(id, { ...a, merchant_key: key });
      if (!a.merchant_key) toKey.push({ ...a, merchant_key: key });
    }
  }

  // One at a time, by plain values (a name with a double quote could split an in() list, H253), and
  // only while the text is still what was read: a rename edited since then is the user's and stays.
  // What time or the limit doesn't allow goes on the next run.
  let failed = 0;
  let lastError: unknown;
  for (const a of losers.slice(0, MAX_DELETES)) {
    if (!timeLeft()) break;
    const { error } = await db
      .from("merchant_aliases")
      .delete()
      .eq("user_id", a.user_id)
      .eq("source_name", a.source_name)
      .eq("alias", a.alias)
      .is("amount", null);
    if (error) {
      failed++;
      lastError = error;
    }
  }
  if (failed) console.error(`Failed to remove ${failed} duplicate alias(es): ${errorTag(lastError)}`);
  for (const a of toKey) {
    const { error } = await db
      .from("merchant_aliases")
      .update({ merchant_key: a.merchant_key })
      .eq("user_id", a.user_id)
      .eq("source_name", a.source_name)
      .is("amount", null)
      .is("merchant_key", null);
    if (error) console.error(`Failed to key an alias: ${errorTag(error)}`);
  }
  return toKey.length;
}

async function fetchUnkeyed(db: Db, limit: number): Promise<TxRow[]> {
  const rows: TxRow[] = [];
  for (let from = 0; from < limit; from += PAGE_SIZE) {
    const { data, error } = await db
      .from("transactions")
      .select("account_uid, entry_reference, creditor_name")
      .is("merchant_key", null)
      .filter("creditor_name", "match", "\\S") // blank names have no key; refetching them would block the rest
      .order("account_uid")
      .order("entry_reference")
      .range(from, Math.min(from + PAGE_SIZE, limit) - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < PAGE_SIZE) break;
  }
  return rows;
}

// Never throws: a failed read logs and skips the step, so the steps after it still run.
export async function fillMerchantKeys(db: Db, timeLeft: () => boolean, limit = 2000) {
  try {
    return await fill(db, timeLeft, limit);
  } catch (err) {
    console.error(`merchant key backfill failed: ${errorTag(err)}`);
    return { keys: 0, aliases: 0 };
  }
}

async function fill(db: Db, timeLeft: () => boolean, limit: number) {
  if (!timeLeft()) return { keys: 0, aliases: 0 };
  const aliases = await keyAliases(db, timeLeft);
  if (!timeLeft()) return { keys: 0, aliases };

  const updates = (await fetchUnkeyed(db, limit)).flatMap((row) => {
    const { key } = normalizeMerchant(row.creditor_name);
    if (!key) return [];
    return [{
      account_uid: row.account_uid,
      entry_reference: row.entry_reference,
      update: { merchant_key: key },
      guardColumn: "merchant_key",
    }];
  });
  await applyGroupedUpdates(db, updates);
  return { keys: updates.length, aliases };
}
