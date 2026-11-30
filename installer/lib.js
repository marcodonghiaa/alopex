// Pure helpers for the one-command installer (index.js), kept apart so they can be tested
// without a network, a terminal or the Supabase / Vercel CLIs.

const path = require('node:path');

// "https://abcd.supabase.co/" -> "abcd" ('' when it isn't a Supabase project URL).
function refFromUrl(url) {
  return String(url || '').match(/^https:\/\/([a-z0-9]+)\.supabase\.co\/?$/)?.[1] || '';
}

// The saved login lives in the project it was made in: on another project it is forgotten, so the
// login step creates it there (also when that run stops before the login step and is started again).
function projectEnv(previousRef, ref, url) {
  return previousRef === ref ? { SUPABASE_URL: url } : { SUPABASE_URL: url, USER_ID: '', LOGIN_EMAIL: '' };
}

// `supabase projects api-keys --output json`: match by prefix, not by position or field name.
// cron: the key the scheduled sync stores in Vault (and so in pg_net's queue). A secret key named
// "cron", when the owner made one, so it can be revoked without touching the main key; else the main one.
function pickKeys(keys) {
  const find = (prefix, ok = () => true) => keys.find((k) => k.api_key?.startsWith(prefix) && ok(k))?.api_key || '';
  const cron = find('sb_secret_', (k) => k.name === 'cron');
  const secret = find('sb_secret_', (k) => k.name !== 'cron') || cron;
  return { publishable: find('sb_publishable_'), secret, cron: cron || secret };
}

const sqlString = (value) => `'${String(value).replace(/'/g, "''")}'`;

// The pg_cron jobs (migrations 20261117000000 / 20261118000000) read these two Vault secrets.
// Setting them is what turns the scheduled sync on. Safe to run again: it updates in place.
function vaultSql(secrets) {
  const lines = Object.entries(secrets).map(([name, value]) => {
    const n = sqlString(name);
    const v = sqlString(value);
    return `  if exists (select 1 from vault.secrets where name = ${n}) then
    perform vault.update_secret((select id from vault.secrets where name = ${n}), ${v});
  else
    perform vault.create_secret(${v}, ${n});
  end if;`;
  });
  return `do $$\nbegin\n${lines.join('\n')}\nend\n$$;\n`;
}

// Only the keys declared here are pushed, so every other remote auth setting stays as it is.
// Shortest password the installer and Supabase Auth accept for a new password.
const MIN_PASSWORD = 12;
// minPassword only when it should be pushed: closeAuth passes it only to raise the project's.
function authConfigToml({ siteUrl, minPassword } = {}) {
  const lines = ['project_id = "installer"', '', '[auth]', 'enable_signup = false'];
  // The login guards every linked bank's data and the dashboard is public: 12 characters, not 6.
  if (minPassword) lines.push(`minimum_password_length = ${minPassword}`);
  if (siteUrl) {
    lines.push(`site_url = "${siteUrl}"`, `additional_redirect_urls = ["${siteUrl}/reset-password"]`);
  }
  return `${lines.join('\n')}\n`;
}

// The project's minimum password length from `supabase config diff --output-format json` run
// against a config declaring `declared`: the remote value when they differ, `declared` when auth
// was compared and nothing differs, null when unknown (auth not returned, no JSON).
function remotePasswordLength(output, declared) {
  const line = String(output).split('\n').reverse().find((l) => l.trim().startsWith('{'));
  let diff;
  try { diff = JSON.parse(line); } catch { return null; }
  if (!diff?.scope?.present?.includes('auth') || !Array.isArray(diff.changes)) return null;
  const change = diff.changes.find((c) => c?.path?.join('.') === 'auth.minimum_password_length');
  if (!change) return declared;
  return Number.isInteger(change.remote) ? change.remote : null;
}

// `vercel deploy --prod` prints the deployment URL on stdout and "Aliased: https://..." for the
// project's stable address. Prefer the alias: a deployment URL changes on every deploy.
function vercelUrl(output) {
  const text = String(output);
  const aliased = text.match(/Aliased:\s*(https:\/\/[^\s[\]]+)/)?.[1];
  if (aliased) return aliased;
  const urls = text.match(/https:\/\/[a-z0-9.-]+\.vercel\.app/g);
  return urls ? urls[urls.length - 1] : '';
}

// Lowercase, dashes only, as Vercel wants project names.
function projectSlug(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90) || 'alopex';
}

function nodeTooOld(version, min = 20) {
  return Number(String(version).replace(/^v/, '').split('.')[0]) < min;
}

// GitHub serves any branch as a .tar.gz, so the install needs neither git nor a GitHub account.
const tarballUrl = (repo, ref) => `https://codeload.github.com/${repo}/tar.gz/${encodeURIComponent(ref)}`;
// The repos a release downloads (ALOPEX_*_REPO can point at a fork).
const REPOS = { backend: 'marcodonghiaa/alopex', dashboard: 'marcodonghiaa/alopex-web' };

const sha256 = (buf) => require('crypto').createHash('sha256').update(buf).digest('hex');
// FN-3: whoever can move or re-push a release tag would otherwise choose the code every install
// runs. `npm run checksums` (the release step, checked again by prepublishOnly) writes each
// tarball's sha256 into package.json, which npm's own integrity covers. A download that doesn't
// match is refused before it is unpacked. Only a repo or ref chosen by hand (a fork,
// ALOPEX_REF=main) may have no checksum: then it is unpacked with a warning.
function tarballCheck(archive, { pkg, repo, ref, chosen = false }) {
  const t = pkg && pkg.tarballs;
  const expected = t && t.ref === ref && t.sha256 && t.sha256[repo];
  if (!expected) {
    return chosen
      ? { warn: `${repo} at ${ref} is not checked: this installer only knows the checksums of its own release.` }
      : { error: `This installer has no checksum for ${repo} at ${ref}, so it won't run that code. Use the published installer: npx create-alopex@latest` };
  }
  if (sha256(archive) !== expected) {
    return { error: `The download of ${repo} at ${ref} does not match the release this installer was published with. Nothing was installed. Try again later, and if it keeps happening, report it at https://github.com/${REPOS.backend}/issues` };
  }
  return {};
}

// A path pasted or dragged into a terminal: macOS adds backslash escapes or quotes, ~ means home.
function cleanPath(input, home) {
  let p = String(input).trim().replace(/^(['"])(.*)\1$/, '$2');
  if (process.platform !== 'win32') p = p.replace(/\\(.)/g, '$1');
  return p.replace(/^~(?=$|[\\/])/, home);
}

// `supabase secrets set --env-file`: double-quoted values, newlines as \n (the PEM). Empty ones are skipped.
function secretsEnv(secrets) {
  return Object.entries(secrets)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}="${String(v).trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n')}"`)
    .join('\n') + '\n';
}

// `vercel inspect <url> --json`: the project's stable *.vercel.app address among the deployment's
// aliases (not a -git- branch one), shortest first.
function pickAlias(json) {
  let d;
  try { d = JSON.parse(json); } catch { return ''; }
  const list = [].concat(d.aliases || [], d.alias || []).map((a) => (typeof a === 'string' ? a : a.domain || a.alias || a.url || ''));
  const hosts = list.map((a) => a.replace(/^https?:\/\//, '')).filter((h) => h && !/-git-/.test(h));
  hosts.sort((a, b) => a.length - b.length);
  return hosts[0] ? `https://${hosts[0]}` : '';
}

// One free call (list models) tells a wrong key from a right one before it is saved. An outage
// must not block setup, so an unreachable API keeps the key and says so.
async function checkGeminiKey(key, doFetch = fetch) {
  let res;
  try {
    res = await doFetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=1&key=${encodeURIComponent(key)}`);
  } catch {
    return { ok: false, unreachable: true, message: "Couldn't reach Google to check the key; it is saved, check it later." };
  }
  if (res.ok) return { ok: true };
  if (res.status >= 500) return { ok: false, unreachable: true, message: `Google answered HTTP ${res.status}; the key is saved, check it later.` };
  return { ok: false, message: 'Google rejected that key. Paste it again (copy the whole key), or press Enter to skip.' };
}

// The one argument is the install folder. -h/--help asks for usage, wherever it is; any other
// word starting with "-" is an option we don't have, never a folder name (#132). After "--"
// every word is a folder name.
function parseArgs(argv) {
  const end = argv.indexOf('--');
  const options = end === -1 ? argv : argv.slice(0, end);
  const words = end === -1 ? argv : [...options, ...argv.slice(end + 1)];
  if (options.some((a) => a === '-h' || a === '--help')) return { help: true };
  const option = options.find((a) => a.startsWith('-'));
  if (option) {
    // No hint for a word the % rule below would refuse anyway (polish-5 I4).
    const hint =
      option.startsWith('--') || option.includes('%') ? '' : ` For a folder starting with "-", write ./${option}.`;
    return { error: `Unknown option ${option}.${hint}` };
  }
  if (words.length > 1) return { error: 'Give at most one folder.' };
  // On Windows the folder reaches cmd (tar -C), which expands %VAR% even inside quotes.
  if (words[0] && words[0].includes('%')) return { error: 'The folder name cannot contain %.' };
  return { folder: words[0] || 'alopex' };
}

const USAGE = `Usage: npx create-alopex [options] [folder]

Installs Alopex into [folder] (default: ./alopex), or updates the install already there.
Run inside an install with no folder to update that one.

Options:
  -h, --help  Show this help.
  --          Everything after it is the folder, even a name starting with "-".`;

// Where to install. Run with no folder from inside an install, or any folder in it (backend/, to
// update it), that install: not a new one in alopex/alopex with a second Supabase project
// (polish-5 I1).
function installRoot(folder, cwd, exists) {
  const root = path.resolve(cwd, folder);
  // Saved answers plus both of our apps: another project's backend/.env alone is not one.
  const isInstall = (dir) =>
    ['backend/.env', 'backend/env-file.js', 'dashboard/package.json'].every((f) => exists(path.join(dir, f)));
  if (folder !== 'alopex' || isInstall(root)) return root;
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (isInstall(dir)) return dir;
    if (path.dirname(dir) === dir) return root;
  }
}

// What main() does with its arguments, before it touches anything: print usage and stop, refuse
// the arguments, or install into the folder.
function startup(argv) {
  const args = parseArgs(argv);
  if (args.help) return { exit: 0, out: USAGE };
  if (args.error) return { exit: 1, err: `${args.error}\n\n${USAGE}` };
  return { folder: args.folder };
}

// `supabase orgs create` answers in plain text even with --output json ("Created organization: ..."),
// so its output is never parsed: list the orgs again instead (e2e #3). run(args) returns stdout.
function orgsAfterCreate(run, name) {
  run(['orgs', 'create', name, '--output', 'json', '--yes']);
  return JSON.parse(run(['orgs', 'list', '--output', 'json']));
}

// Why this email/password can't become the login, or null. An Enter typed during a long wait
// used to answer the Email question with nothing (e2e #5).
function loginProblem(email, password) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return 'That is not an email address. Type the one you will sign in with.';
  if (password.length < MIN_PASSWORD) return `The password needs at least ${MIN_PASSWORD} characters.`;
  return null;
}

const banner = (version) => `create-alopex ${version}`;
// The last line: a first install still has to connect a bank, an update is ready to use (e2e #21).
const doneLine = (url, email, updating) =>
  updating ? `Updated! ${url} , sign in as ${email}.` : `Done! ${url} , sign in as ${email}, then Accounts -> Connect a bank.`;
// null when the signed-in Supabase account can see the project, else what to do (e2e #20).
const projectProblem = (projects, ref) =>
  projects.some((p) => p.id === ref || p.ref === ref)
    ? null
    : `Project ${ref} isn't in the Supabase account you're signed in to. Sign in with the account that owns it (run \`supabase logout\`, then \`supabase login\`), then run this again.`;
// An update keeps backend/.env, so the first-time estimate would mislead.
const intro = (app, updating) =>
  updating
    ? `Updating ${app}: keeps your settings, applies what's new (a few minutes).`
    : `${app} setup: about 30 minutes the first time, most of it on Enable Banking's site.`;

module.exports = { orgsAfterCreate, loginProblem, banner, intro, projectProblem, doneLine, USAGE, startup, parseArgs, installRoot, checkGeminiKey,  cleanPath, secretsEnv, pickAlias, refFromUrl, projectEnv, pickKeys, vaultSql, authConfigToml, remotePasswordLength, MIN_PASSWORD, vercelUrl, projectSlug, nodeTooOld, tarballUrl, sqlString, REPOS, sha256, tarballCheck };
