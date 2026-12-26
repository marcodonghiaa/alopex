import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { buildJwt, fetchAllAccounts, importCoinbaseKey, planHoldings, saveUnpriced, syncCoinbase } from "./coinbase.ts";

const account = (currency: string, value: unknown, over: Record<string, unknown> = {}) => ({ currency, name: `${currency} Wallet`, available_balance: { value }, ...over });

Deno.test("a funded, mapped account becomes a holding row; zero balances are listed to zero", () => {
  assertEquals(planHoldings([account("USDC", "12.5")], "u1").rows, [
    { user_id: "u1", asset_symbol: "USDC", name: "USDC Wallet", amount: 12.5, source: "Coinbase", coingecko_id: "usd-coin" },
  ]);
  const { rows, zeroed } = planHoldings([account("BTC", "0"), account("ETH", "0.00000000")], "u1");
  assertEquals([rows, zeroed], [[], ["BTC", "ETH"]]);
});

Deno.test("a malformed balance is skipped, never treated as zero; unmapped coins are neither written nor zeroed", () => {
  assertEquals(planHoldings([account("BTC", "oops"), account("ETH", undefined, { available_balance: undefined })], "u1"), { rows: [], zeroed: [], unmapped: [] });
  const { rows, zeroed, unmapped } = planHoldings([account("ZZZNEW", "5"), account("ZZZOLD", "0")], "u1");
  assertEquals([rows, zeroed, unmapped], [[], [], [{ user_id: "u1", asset_symbol: "ZZZNEW", amount: 5 }]]);
});

// Regression: only the first page (about 49 accounts) was read.
Deno.test("follows the cursor until the last page, and a repeating cursor ends the walk", async () => {
  const pages: Record<string, Record<string, unknown>> = {
    "": { accounts: [{ id: 1 }, { id: 2 }], has_next: true, cursor: "c2" },
    c2: { accounts: [{ id: 3 }], has_next: true, cursor: "c3" },
    c3: { accounts: [{ id: 4 }], has_next: false, cursor: "" },
  };
  const asked: Array<string | null> = [];
  const accounts = await fetchAllAccounts(async (cursor) => (asked.push(cursor), pages[cursor ?? ""]));
  assertEquals([accounts.map((a) => a.id), asked], [[1, 2, 3, 4], [null, "c2", "c3"]]);
  let calls = 0;
  assertEquals((await fetchAllAccounts(async () => (calls++, { accounts: [{ id: calls }], has_next: true, cursor: "same" }))).length, 2);
});

// protects=Coinbase accepts the request; fails_when=the Coinbase-format key (seed + public key)
// imports wrong or the signature doesn't verify against the key's public half
Deno.test("signs an EdDSA JWT with a Coinbase-format key that its public key verifies", async () => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const coinbaseKey = btoa(String.fromCharCode(...pkcs8.slice(-32), ...pub));
  const jwt = await buildJwt("organizations/x/apiKeys/y", await importCoinbaseKey(coinbaseKey), 1_800_000_000);
  const [h, p, s] = jwt.split(".");
  const dec = (x: string) => Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  assertEquals(JSON.parse(new TextDecoder().decode(dec(h))).alg, "EdDSA");
  assertEquals(JSON.parse(new TextDecoder().decode(dec(p))), {
    sub: "organizations/x/apiKeys/y", iss: "cdp", nbf: 1_800_000_000, exp: 1_800_000_120, uri: "GET api.coinbase.com/api/v3/brokerage/accounts",
  });
  assert(await crypto.subtle.verify({ name: "Ed25519" }, pair.publicKey, dec(s), new TextEncoder().encode(`${h}.${p}`)));
});

Deno.test("without keys the step is skipped; with keys but no owner it fails clearly", async () => {
  assertEquals(await syncCoinbase({ from: () => ({}) }, {}), null);
  const err = await syncCoinbase({ from: () => ({}) }, { keyName: "k", privateKey: "p" }).catch((e) => e);
  assertEquals(err.code, "COINBASE_USER_ID_MISSING");
});

// H045/H053: the map held 4 majors plus 2 staking tokens, so most coins on Coinbase were skipped.
Deno.test("the common Coinbase coins are priced, each under its CoinGecko id", () => {
  const { rows, unmapped } = planHoldings(
    ["SOL", "XRP", "ADA", "DOGE", "DOT", "LTC", "LINK", "AVAX", "POL", "XLM", "ATOM", "UNI", "SHIB", "BCH", "DAI", "EURC",
      "NEAR", "ARB", "OP", "APT", "SUI", "FIL", "ICP", "HBAR", "ALGO", "XTZ", "TRX", "MKR", "LDO", "GRT", "PEPE", "CRV"]
      .map((s) => account(s, "1")),
    "u1",
  );
  assertEquals(unmapped, []);
  assertEquals(rows.find((r) => r.asset_symbol === "SOL")?.coingecko_id, "solana");
  assertEquals(rows.find((r) => r.asset_symbol === "EURC")?.coingecko_id, "euro-coin");
});

// H185: Coinbase reports funds tied up in open orders as `hold`, and two accounts can share a
// currency. The holding is their sum; a symbol is zeroed only when its total is zero.
Deno.test("adds available and hold across accounts of one currency; a zero account no longer wipes a funded one", () => {
  const { rows, zeroed } = planHoldings([
    account("BTC", "0.5", { hold: { value: "0.25" } }),
    account("BTC", "0", { name: "BTC Vault" }),
    account("ETH", "0", { hold: { value: "1" } }),
    account("SOL", "0", { hold: { value: "0" } }),
  ], "u1");
  assertEquals(rows.map((r) => [r.asset_symbol, r.amount, r.name]), [["BTC", 0.75, "BTC Wallet"], ["ETH", 1, "ETH Wallet"]]);
  assertEquals(zeroed, ["SOL"]);
});

Deno.test("one account per currency with no hold keeps exactly the amount it had before", () => {
  const { rows } = planHoldings([account("USDC", "12.5"), account("BTC", "0.123456789", { hold: { value: "0" } })], "u1");
  assertEquals(rows.map((r) => r.amount), [12.5, 0.123456789]);
});

Deno.test("an unreadable balance or hold leaves that currency untouched, never partly summed or zeroed", () => {
  const { rows, zeroed } = planHoldings([
    account("BTC", "1"),
    account("BTC", "oops"),
    account("ETH", "0", { hold: { value: "x" } }),
  ], "u1");
  assertEquals([rows, zeroed], [[], []]);
});

// H045: a coin with no CoinGecko id was only logged, so its value was left out of crypto and net
// worth without a word in the dashboard. The sync now keeps the owner's list of those coins.
type Call = [string, ...unknown[]];
function recordingDb(errorOn?: string) {
  const calls: Call[] = [];
  const chain = (table: string): Record<string, unknown> => {
    const q: Record<string, unknown> = {};
    for (const m of ["delete", "eq", "not", "upsert"]) {
      q[m] = (...args: unknown[]) => {
        calls.push([`${table}.${m}`, ...args]);
        return q;
      };
    }
    q.then = (resolve: (v: unknown) => void) => resolve({ error: errorOn && calls.some(([c]) => c.endsWith(errorOn)) ? new Error(errorOn) : null });
    return q;
  };
  return { db: { from: chain }, calls };
}

Deno.test("H045 saveUnpriced stores this run's unpriced coins and drops the ones now priced or gone", async () => {
  const { db, calls } = recordingDb();
  await saveUnpriced(db, "u1", [{ user_id: "u1", asset_symbol: "ZZZNEW", amount: 5 }, { user_id: "u1", asset_symbol: "EUR", amount: 120.5 }]);
  assertEquals(calls, [
    ["coinbase_unpriced.delete"],
    ["coinbase_unpriced.eq", "user_id", "u1"],
    ["coinbase_unpriced.not", "asset_symbol", "in", '("ZZZNEW","EUR")'],
    ["coinbase_unpriced.upsert", [{ user_id: "u1", asset_symbol: "ZZZNEW", amount: 5 }, { user_id: "u1", asset_symbol: "EUR", amount: 120.5 }], { onConflict: "user_id,asset_symbol" }],
  ]);
});

Deno.test("H045 saveUnpriced with nothing unpriced clears the list and writes nothing", async () => {
  const { db, calls } = recordingDb();
  await saveUnpriced(db, "u1", []);
  assertEquals(calls, [["coinbase_unpriced.delete"], ["coinbase_unpriced.eq", "user_id", "u1"]]);
});

Deno.test("H045 saveUnpriced throws a database error, so the step reports failed", async () => {
  const { db } = recordingDb("delete");
  const err = await saveUnpriced(db, "u1", []).catch((e) => e);
  assertEquals(err?.message, "delete");
});
