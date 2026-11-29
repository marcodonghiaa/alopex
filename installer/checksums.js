#!/usr/bin/env node
// Release step (FN-3), run from installer/ after tagging v<version> on both repos:
//   npm run checksums   writes the sha256 of both release tarballs into package.json ("tarballs")
//   --check             (prepublishOnly) refuses to publish when they are missing or don't match
// The installer refuses a download whose sha256 differs (lib.tarballCheck). Not shipped in the package.
const fs = require('fs');
const path = require('path');
const lib = require('./lib');

const file = path.join(__dirname, 'package.json');
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
const ref = `v${pkg.version}`;

(async () => {
  const sha256 = {};
  for (const repo of Object.values(lib.REPOS)) {
    const res = await fetch(lib.tarballUrl(repo, ref));
    if (!res.ok) throw new Error(`${repo} at ${ref}: HTTP ${res.status} (tag both repos first)`);
    sha256[repo] = lib.sha256(Buffer.from(await res.arrayBuffer()));
  }
  const tarballs = { ref, sha256 };
  if (process.argv.includes('--check')) {
    if (JSON.stringify(pkg.tarballs) !== JSON.stringify(tarballs)) {
      throw new Error(`package.json has no or stale checksums for ${ref}: run npm run checksums and commit it`);
    }
    console.log(`Checksums for ${ref} match.`);
    return;
  }
  pkg.tarballs = tarballs;
  fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`Wrote the checksums for ${ref} to package.json:`, sha256);
})().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
