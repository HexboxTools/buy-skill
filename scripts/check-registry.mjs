/**
 * Checks the catalog entries a pull request adds or changes under
 * `registry/providers/`, and fails the job when one of them could not be paid.
 *
 * A seller lists a service by adding one file, `registry/providers/<org>/<name>/PAY.md`.
 * Anyone can open that pull request, so this runs the way the listing check
 * does: from the default branch, against the pull request's files as data,
 * with no secret in reach. It asks the listed URL what an agent would ask it,
 * with one unpaid request through the same guarded prober, and reads the 402
 * with the parser the CLI uses. It signs nothing and pays nothing, and it
 * never lists anything: a maintainer still merges.
 *
 * The summary holds this script's own wording. A path that is not shaped like
 * `<org>/<name>/PAY.md` is reported without being echoed.
 *
 * Usage: node scripts/check-registry.mjs <registry dir> <changes file> [summary.md] [base registry dir]
 *   <registry dir>       the pull request's `registry/` directory
 *   <changes file>       `git diff --name-status <base>...<head> -- registry/`
 *   <base registry dir>  the base branch's `registry/`, so a changed entry is
 *                        compared with what it replaces
 *
 *        node scripts/check-registry.mjs <registry dir> --all [summary.md]
 *   Quotes every entry in `<registry dir>` as it stands, for the scheduled run:
 *   a seller's price or tokens can move after the entry merged.
 */

import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseFrontmatter, parsePayDoc } from '@celo/buy-registry';
import { probe, readChallenge, safeOrigin } from './check-listing.mjs';

/** Orgs whose entries the buy gateway serves itself. They are not listed here. */
export const RESERVED = new Set(['buy', 'cencori', 'chainstack', 'celo']);
/** The tokens buy pays with on Celo, as `payment.assets` names them. */
const TOKENS = new Set(['USDC', 'USDT', 'USAT']);
const SEGMENT = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_BYTES = 16 * 1024;
const MAX_DESCRIPTION = 500;
const MAX_ENTRIES = 10;
export const NOTICE = '> Experimental listing:';
/** Files a maintainer keeps next to the entries. A change to one is not an entry. */
const DOCS = new Set(['registry/README.md', 'registry/LISTING.md']);

/** A decimal amount as a whole number of 1e-18 units, so two prices compare exactly. */
const DECIMAL = /^\d+(?:\.\d{1,18})?$/;
const units = (decimal) => {
  const [whole, fraction = ''] = decimal.split('.');
  return BigInt(whole + fraction.padEnd(18, '0'));
};

/**
 * The spending caps the entry's own examples pay `service_url` with: every
 * `buy curl --max-amount <number>` whose URL has the entry's origin and path.
 * An example for another route is left alone, since only `service_url` is
 * quoted, and so is a placeholder such as `<quoted amount>`. `token` is the
 * example's `--token`, when it names one.
 */
export function exampleCaps(body, serviceUrl) {
  const caps = [];
  const commands = String(body).replace(/\\\r?\n/g, ' ').split('\n');
  for (const command of commands) {
    if (!/\bbuy\s+curl\b/.test(command)) continue;
    const cap = command.match(/--max-amount[\s=]+(\S+)/)?.[1];
    if (!cap || !DECIMAL.test(cap)) continue;
    const target = command.match(/https:\/\/[^\s'"`]+/)?.[0];
    let url;
    try {
      url = new URL(target);
    } catch {
      continue;
    }
    if (url.origin !== serviceUrl.origin || url.pathname !== serviceUrl.pathname) continue;
    caps.push({ cap, token: command.match(/--token[\s=]+([A-Za-z]+)/)?.[1]?.toUpperCase() });
  }
  return caps;
}

/**
 * The examples that cannot work as written: the cap is below what the 402
 * asks. An example that names a token is held to that token's price; one that
 * does not is held to the cheapest listed token, so it fails only when no
 * token the entry lists could pay within the cap.
 */
export function capProblems(caps, offers) {
  const problems = [];
  for (const { cap, token } of caps) {
    const held = offers.filter((offer) => (token ? offer.symbol === token : true));
    if (held.length === 0) continue;
    const cheapest = held.reduce((a, b) => (units(b.price) < units(a.price) ? b : a));
    if (units(cap) < units(cheapest.price)) {
      problems.push(
        `the example pays with \`--max-amount ${cap}\` and the 402 asks ${cheapest.price} ${cheapest.symbol}, so buy would refuse it at the cap`,
      );
    }
  }
  return [...new Set(problems)];
}

/**
 * The entries a diff touches. Renames and copies count as an addition at the
 * new path; a deletion is kept so the summary can say so.
 */
export function changedEntries(nameStatus) {
  const changes = [];
  for (const line of String(nameStatus).split('\n')) {
    const [status, ...paths] = line.split('\t');
    if (!status || paths.length === 0) continue;
    const path = paths[paths.length - 1];
    if (!path.startsWith('registry/') || DOCS.has(path)) continue;
    const kind = status[0] === 'D' ? 'removed' : status[0] === 'M' ? 'changed' : 'added';
    const match = path.match(/^registry\/providers\/([^/]+)\/([^/]+)\/PAY\.md$/);
    if (!match || !SEGMENT.test(match[1]) || !SEGMENT.test(match[2])) {
      changes.push({ kind, misplaced: true });
      continue;
    }
    changes.push({ kind, fqn: `${match[1]}/${match[2]}`, org: match[1] });
  }
  return changes;
}

/** Everything that can be said about one entry without the network. */
export function readEntry(content, fqn, { added }) {
  const problems = [];
  if (Buffer.byteLength(content) > MAX_BYTES) return { problems: ['the file is over 16 KB'] };
  let entry;
  let data;
  try {
    entry = parsePayDoc(content, fqn);
    ({ data } = parseFrontmatter(content));
  } catch {
    return { problems: ['the frontmatter does not parse, or `name` does not match the path'] };
  }
  if (entry.description.length > MAX_DESCRIPTION) {
    problems.push('`description` is over 500 characters');
  }
  if (data.stage !== undefined && data.stage !== 'experimental') {
    problems.push('`stage` can only be `experimental`');
  }
  if (added && data.stage !== 'experimental') {
    problems.push('a new listing starts as `stage: experimental`');
  }
  if (data.stage === 'experimental' && !entry.body.split('\n').some((l) => l.startsWith(NOTICE))) {
    problems.push('the body needs the experimental notice, as in registry/LISTING.md');
  }
  if (data.service_method !== undefined && data.service_method !== 'POST') {
    problems.push('`service_method` can only be `POST`; leave it out for GET');
  }
  if (!entry.payment.schemes.includes('exact')) problems.push('`payment.schemes` needs `exact`');
  if (!entry.payment.networks.includes('celo')) problems.push('`payment.networks` needs `celo`');
  const assets = entry.payment.assets;
  if (assets.some((asset) => !TOKENS.has(asset))) {
    problems.push('`payment.assets` can hold USDC, USDT and USAT only');
  }
  const origin = safeOrigin(entry.serviceUrl);
  if (!origin) problems.push('`service_url` is not a public HTTPS URL on port 443');
  const url = origin ? new URL(entry.serviceUrl) : undefined;
  return {
    problems,
    assets: assets.filter((asset) => TOKENS.has(asset)),
    origin,
    route: url && {
      method: data.service_method === 'POST' ? 'POST' : 'GET',
      path: `${url.pathname}${url.search}`,
    },
    caps: url ? exampleCaps(entry.body, url) : [],
  };
}

/**
 * What a change to an existing entry may not do on its own: move the listing to
 * another origin (buyers would pay whoever answers there), or drop
 * `stage: experimental`. Both are for a maintainer to confirm with the seller,
 * so the check fails and says so. `baseContent` is the entry as it is on the
 * base branch.
 */
export function compareWithBase(content, baseContent, fqn) {
  let entry;
  let data;
  let base;
  let baseData;
  try {
    entry = parsePayDoc(content, fqn);
    ({ data } = parseFrontmatter(content));
    base = parsePayDoc(baseContent, fqn);
    ({ data: baseData } = parseFrontmatter(baseContent));
  } catch {
    return [];
  }
  const problems = [];
  if (safeOrigin(entry.serviceUrl) !== safeOrigin(base.serviceUrl)) {
    problems.push('`service_url` moves to another origin; a maintainer confirms this with the seller');
  }
  if (baseData.stage === 'experimental' && data.stage !== 'experimental') {
    problems.push('only a maintainer lifts `stage: experimental`');
  }
  return problems;
}

/**
 * Every check for the changed entries. `read`, `readBase` and `request` are
 * injected by tests. `readBase` reads an entry from the base branch; a changed
 * entry whose base copy cannot be read is checked as if it were new. An entry
 * of kind `listed` is one already merged, quoted again by the scheduled run.
 * `limit` is how many entries one run quotes.
 */
export async function checkRegistry(changes, { read, readBase, request = probe, limit = MAX_ENTRIES }) {
  const results = [];
  const add = (ok, entry, detail) => results.push({ ok, entry, detail });
  let quoted = 0;
  for (const change of changes) {
    if (change.misplaced) {
      add(false, '(other file)', 'only `registry/providers/<org>/<name>/PAY.md` files belong under `registry/`, with lowercase names');
      continue;
    }
    const { fqn, org, kind } = change;
    if (RESERVED.has(org)) {
      add(false, fqn, 'this org name is reserved for services the buy gateway serves itself');
      continue;
    }
    if (kind === 'removed') {
      add(true, fqn, 'removed; a maintainer confirms it with the seller');
      continue;
    }
    let content;
    try {
      content = read(fqn);
    } catch {
      add(false, fqn, 'the file cannot be read');
      continue;
    }
    let baseContent;
    if (kind === 'changed') {
      try {
        baseContent = readBase?.(fqn);
      } catch {
        baseContent = undefined;
      }
    }
    const added = kind === 'added' || (kind === 'changed' && baseContent === undefined);
    const entry = readEntry(content, fqn, { added });
    if (baseContent !== undefined) entry.problems.push(...compareWithBase(content, baseContent, fqn));
    for (const problem of entry.problems) add(false, fqn, problem);
    if (entry.problems.length > 0) continue;
    if (++quoted > limit) {
      add(false, fqn, 'too many entries in one pull request to quote; split it');
      continue;
    }
    // One unpaid request per entry: every claimed token is judged from the same 402.
    const challenge = readChallenge(await request(entry.origin, entry.route));
    const offers = new Map(challenge.offers.map((offer) => [offer.symbol, offer]));
    for (const asset of entry.assets) {
      const offer = offers.get(asset);
      if (offer) {
        add(true, fqn, `${asset}: the 402 asks ${offer.price} on Celo and buy can pay it`);
      } else {
        const why = challenge.problems[0] ?? 'the 402 has no payable Celo offer in this token';
        add(false, fqn, `${asset}: ${why}`);
      }
    }
    const listed = challenge.offers.filter((offer) => entry.assets.includes(offer.symbol));
    for (const problem of capProblems(entry.caps, listed)) add(false, fqn, problem);
  }
  return results;
}

/** Every entry under `<registry dir>/providers`, as the scheduled run checks them. */
export function listedEntries(registryDir) {
  const root = join(registryDir, 'providers');
  const names = (dir) =>
    readdirSync(dir, { withFileTypes: true })
      .filter((item) => item.isDirectory() && SEGMENT.test(item.name))
      .map((item) => item.name)
      .sort();
  return names(root).flatMap((org) =>
    names(join(root, org))
      .filter((name) => existsSync(join(root, org, name, 'PAY.md')))
      .map((name) => ({ kind: 'listed', fqn: `${org}/${name}`, org })),
  );
}

export function summary(results) {
  if (results.length === 0) return 'No catalog entry to check.\n';
  const rows = results.map(
    (r) => `| ${r.ok ? 'pass' : 'fail'} | \`${r.entry}\` | ${r.detail.replace(/\|/g, '\\|')} |`,
  );
  return [
    '### Registry check',
    '',
    'One unpaid request per entry, and the price in each row is what the 402 asked. Nothing was signed or paid, and passing does not list the service: a maintainer reviews and merges.',
    '',
    '| Result | Entry | What the check found |',
    '|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [registryDir, changesFile, summaryFile, baseRegistryDir] = process.argv.slice(2);
  if (!registryDir || !changesFile) {
    console.error('usage: node scripts/check-registry.mjs <registry dir> <changes file>|--all [summary.md] [base registry dir]');
    process.exit(2);
  }
  const all = changesFile === '--all';
  // A symlink could point the read anywhere on the runner; a listing is a
  // plain file that resolves inside the registry directory.
  const reader = (dir) => {
    const root = realpathSync(dir);
    return (fqn) => {
      const path = join(root, 'providers', fqn, 'PAY.md');
      if (!lstatSync(path).isFile() || !realpathSync(path).startsWith(root + sep)) {
        throw new Error('not a plain file in the registry');
      }
      return readFileSync(path, 'utf8');
    };
  };
  const read = reader(registryDir);
  const readBase = !all && baseRegistryDir && existsSync(baseRegistryDir) ? reader(baseRegistryDir) : undefined;
  const changes = all ? listedEntries(registryDir) : changedEntries(readFileSync(changesFile, 'utf8'));
  const results = await checkRegistry(changes, { read, readBase, limit: all ? Infinity : MAX_ENTRIES });
  const text = summary(results);
  process.stdout.write(text);
  if (summaryFile) writeFileSync(summaryFile, text);
  if (results.some((r) => !r.ok)) process.exit(1);
}
