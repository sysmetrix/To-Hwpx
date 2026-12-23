import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).map((arg, index, all) => {
    if (!arg.startsWith('--')) return [arg, true];
    const key = arg.slice(2);
    const next = all[index + 1];
    return [key, next && !next.startsWith('--') ? next : true];
}));

const source = path.resolve(String(args.source || '.'));
const dest = path.resolve(String(args.dest || '_site'));
const legacyVersion = typeof args.legacy === 'string' ? args.legacy : null;
if (args.legacy && !/^\d+\.\d+\.\d+$/.test(legacyVersion || '')) throw new Error('--legacy needs a version, e.g. --legacy 4.21.7');
// Fonts whose redistribution terms are unconfirmed must never reach a public deployment.
const excluded = new Set(['fonts/KoPubWorldDotum-Medium.ttf'].map(file => path.join(source, file)));
const files = [
    'index.html', 'style.css', 'legal.css', 'privacy.html', 'terms.html', 'notices.html',
    'LICENSE', 'robots.txt', 'sitemap.xml', 'sw.js', 'manifest.json', 'changelog.json', 'roadmap.json',
];
const dirs = ['js', 'icons', 'fonts', 'samples', '.well-known'];

fs.mkdirSync(dest, { recursive: true });
for (const file of files) {
    const from = path.join(source, file);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dest, file));
}
for (const dir of dirs) {
    const from = path.join(source, dir);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(dest, dir), { recursive: true, filter: file => !excluded.has(file) });
}

if (legacyVersion) {
    const swPath = path.join(dest, 'sw.js');
    fs.writeFileSync(swPath, isolateLegacyCache(fs.readFileSync(swPath, 'utf8'), legacyVersion));
}

function isolateLegacyCache(sw, version) {
    const patched = sw
        .replace(/const CACHE_PREFIX = 'to-hwpx-v';/, `const CACHE_PREFIX = 'to-hwpx-legacy-v${version}-';`)
        .replace(`const CACHE_VERSION = 'to-hwpx-v${version}';`, `const CACHE_VERSION = 'to-hwpx-legacy-v${version}-cache';`);
    if (!patched.includes(`'to-hwpx-legacy-v${version}-';`) || !patched.includes(`'to-hwpx-legacy-v${version}-cache';`)) {
        throw new Error(`legacy service worker cache could not be isolated for v${version}`);
    }
    return patched;
}
