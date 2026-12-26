// FN-9: every page loaded Geist and Fragment Mono from Google Fonts, which sends each visitor's IP
// to Google without consent (LG München 3 O 17493/20 held that a GDPR breach). The fonts are
// served from the site itself (/fonts), and the CSP no longer allows Google's hosts.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const site = path.join(__dirname, '..', 'site');
const pages = fs.readdirSync(site, { recursive: true }).filter((f) => f.endsWith('.html'));

test('no page or the CSP mentions Google Fonts', () => {
  assert.ok(pages.length > 5);
  for (const f of [...pages.map((p) => path.join('site', p)), 'site/copy.js', 'vercel.json']) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), /fonts\.(googleapis|gstatic)\.com/, f);
  }
  const csp = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8')).headers
    .flatMap((h) => h.headers).find((h) => h.key === 'Content-Security-Policy').value;
  assert.match(csp, /font-src 'self'/);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/);
});

test('every page that names the fonts loads /fonts/fonts.css, and its files exist', () => {
  const css = fs.readFileSync(path.join(site, 'fonts/fonts.css'), 'utf8');
  for (const family of ['Geist', 'Fragment Mono']) assert.match(css, new RegExp(`font-family: ?"${family}"`));
  for (const [, file] of css.matchAll(/url\("?\/fonts\/([^")]+)"?\)/g)) assert.ok(fs.existsSync(path.join(site, 'fonts', file)), file);
  assert.ok(fs.existsSync(path.join(site, 'fonts/OFL.txt')));
  for (const p of pages) {
    const html = fs.readFileSync(path.join(site, p), 'utf8');
    if (/"Geist"|"Fragment Mono"/.test(html)) assert.match(html, /<link rel="stylesheet" href="\/fonts\/fonts\.css">/, p);
  }
});
