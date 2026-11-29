// Supabase Edge Function: list-banks
//
// Powers the bank picker on the Accounts page -- given a country, returns
// Enable Banking's real list of supported banks (ASPSPs) so the user picks
// from a dropdown instead of typing a bank name that has to match exactly.
// Read-only lookup, no writes.
//
// Requires a signed-in user -- otherwise this is an unauthenticated proxy to
// the operator's Enable Banking credentials/quota. verify_jwt is also set in
// supabase/config.toml as a gateway-level backstop; this in-function check is
// the one that's actually reproducible from a plain `supabase functions deploy`.

import { EB_API, EB_KEY_INVALID, ebErrorMessage, ebTimeout, signEnableBankingJwt } from "../_shared/enable-banking.ts";
import { serveWithCors } from "../_shared/origins.ts";
import { userCaller } from "../_shared/clients.ts";
import { callerOrReply } from "../_shared/caller.ts";
import { readJson, TOO_LARGE } from "../_shared/body.ts";
import { isCountryCode } from "../_shared/validate.ts";
import { bankChoices } from "../_shared/bank-info.ts";

Deno.serve(serveWithCors(async (req, json) => {
  if (req.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  const userId = await callerOrReply(req, userCaller, json, "list-banks");
  if (userId instanceof Response) return userId;

  const read = await readJson(req);
  if (read === TOO_LARGE) return json({ error: "Request too large" }, 413);
  if (read === null) return json({ error: "Invalid JSON body" }, 400);
  const body = read as { country?: string };
  if (!body || !isCountryCode(body.country)) {
    return json({ error: "A valid country is required" }, 400);
  }

  const token = await signEnableBankingJwt().catch(() => null);
  if (!token) return json({ error: EB_KEY_INVALID }, 500);

  try {
    const res = await fetch(
      `${EB_API}/aspsps?country=${encodeURIComponent(body.country)}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: ebTimeout() },
    );
    if (!res.ok) {
      console.error("Enable Banking error:", res.status);
      return json({ error: ebErrorMessage(res.status) }, 502);
    }
    const data = await res.json();

    const banks = bankChoices(data.aspsps ?? []);

    return json({ banks });
  } catch {
    return json({ error: "Something went wrong, please try again" }, 500);
  }
}));
