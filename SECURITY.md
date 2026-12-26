# Security Policy

## Reporting a security problem

Please do not open a public issue for a security problem. Report it privately:

1. Go to the **Security** tab of this repository.
2. Click **Report a vulnerability**.
3. Describe what you found and how to reproduce it.

Useful details: the file or feature, the steps to trigger it, and what an attacker could do.

## What to expect

- I read private reports and reply as soon as I can.
- I fix the problem privately first.
- After the fix is released, I publish a security notice so self-hosters know to update.

## Self-hosters

Alopex runs on your own Supabase project. Never share your Supabase `service_role` key, your Enable Banking private key (`.pem` file), or your database password. If you think one leaked, rotate it right away and tell me privately.
