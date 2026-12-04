import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parsePayDoc } from '@celo/buy-registry';
import {
  NOTICE,
  RESERVED,
  capProblems,
  changedEntries,
  checkRegistry,
  compareWithBase,
  exampleCaps,
  listedEntries,
  readEntry,
  summary,
} from './check-registry.mjs';

const USDC = '0xcebA9300f2b948710d2653dD7B07f33A8B32118C';
const USAT = '0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771';
const offer = (asset, extra) => ({
  scheme: 'exact',
  network: 'celo',
  maxAmountRequired: '10000',
  resource: 'https://api.example.com/rates',
  description: '',
  mimeType: '',
  payTo: '0x0000000000000000000000000000000000C0FFEE',
  maxTimeoutSeconds: 60,
  asset,
  extra,
});
const challenge = (...accepts) => ({
  status: 402,
  body: JSON.stringify({ x402Version: 1, error: 'payment required', accepts }),
});
const usdc = offer(USDC, { name: 'USDC', version: '2' });
const usat = offer(USAT, { name: 'Tether America USD', version: '1' });

const payDoc = ({ fqn = 'late/seller', extra = 'stage: experimental\n', assets = 'USDC, USAT', url = 'https://api.example.com/rates', notice = `${NOTICE} an early-stage third-party seller.`, body = 'Body.' } = {}) => `---
name: ${fqn}
title: Late Seller
description: Rates for agents.
category: finance
${extra}service_url: ${url}
payment:
  schemes: [exact]
  networks: [celo]
  assets: [${assets}]
---

# Late Seller

${notice}

${body}
`;

describe('changedEntries', () => {
  it('reads added, changed, renamed and removed entries, and flags anything else under registry/', () => {
    const diff = [
      'A\tregistry/providers/late/seller/PAY.md',
      'M\tregistry/providers/abapay/bill-payments/PAY.md',
      'R090\tregistry/providers/old/name/PAY.md\tregistry/providers/new/name/PAY.md',
      'D\tregistry/providers/gone/seller/PAY.md',
      'A\tregistry/providers/late/seller/logo.svg',
      'A\tregistry/providers/Late/Seller/PAY.md',
      'A\tregistry/providers/deep/er/path/PAY.md',
      'M\tregistry/README.md',
      'M\tscripts/check-registry.mjs',
      '',
    ].join('\n');
    assert.deepEqual(changedEntries(diff), [
      { kind: 'added', fqn: 'late/seller', org: 'late' },
      { kind: 'changed', fqn: 'abapay/bill-payments', org: 'abapay' },
      { kind: 'added', fqn: 'new/name', org: 'new' },
      { kind: 'removed', fqn: 'gone/seller', org: 'gone' },
      { kind: 'added', misplaced: true },
      { kind: 'added', misplaced: true },
      { kind: 'added', misplaced: true },
    ]);
  });
});

describe('readEntry', () => {
  it('accepts a new experimental entry and quotes its URL with GET', () => {
    const entry = readEntry(payDoc(), 'late/seller', { added: true });
    assert.deepEqual(entry.problems, []);
    assert.deepEqual(entry.assets, ['USDC', 'USAT']);
    assert.equal(entry.origin, 'https://api.example.com');
    assert.deepEqual(entry.route, { method: 'GET', path: '/rates' });
  });

  it('quotes a POST-only route with POST and keeps the query string', () => {
    const entry = readEntry(
      payDoc({ extra: 'stage: experimental\nservice_method: POST\n', url: 'https://api.example.com/a?x=1' }),
      'late/seller',
      { added: true },
    );
    assert.deepEqual(entry.route, { method: 'POST', path: '/a?x=1' });
  });

  const cases = [
    ['a new entry without the experimental stage', { extra: '' }, /starts as `stage: experimental`/],
    // From @celo/buy-registry 0.8.7 the parser refuses these values itself.
    ['another stage value', { extra: 'stage: curated\n' }, /can only be `experimental`|does not parse/],
    ['an experimental entry without the notice', { notice: 'Hello.' }, /experimental notice/],
    ['service_method: GET', { extra: 'stage: experimental\nservice_method: GET\n' }, /can only be `POST`|does not parse/],
    ['a token buy cannot pay', { assets: 'USDC, cNGN' }, /USDC, USDT and USAT only/],
    ['a plain-http URL', { url: 'http://api.example.com/rates' }, /public HTTPS URL/],
    ['a private host', { url: 'https://localhost/rates' }, /public HTTPS URL/],
    ['a name that is not the path', { fqn: 'other/name' }, /does not parse/],
  ];
  for (const [label, over, pattern] of cases) {
    it(`refuses ${label}`, () => {
      const { problems } = readEntry(payDoc(over), 'late/seller', { added: true });
      assert.ok(problems.some((p) => pattern.test(p)), problems.join('; '));
    });
  }

  it('lets a changed entry drop the tag, which is how it comes off', () => {
    const { problems } = readEntry(payDoc({ extra: '', notice: 'Hello.' }), 'late/seller', { added: false });
    assert.deepEqual(problems, []);
  });

  it('refuses a description over 500 characters and a file over 16 KB', () => {
    const long = payDoc().replace('Rates for agents.', 'x'.repeat(501));
    assert.match(readEntry(long, 'late/seller', { added: true }).problems.join(), /over 500/);
    assert.match(readEntry(payDoc() + 'x'.repeat(17000), 'late/seller', { added: true }).problems.join(), /16 KB/);
  });
});

describe('checkRegistry', () => {
  const added = [{ kind: 'added', fqn: 'late/seller', org: 'late' }];

  it('passes each claimed token the 402 offers, from one request', async () => {
    const requests = [];
    const results = await checkRegistry(added, {
      read: () => payDoc(),
      request: async (origin, route) => {
        requests.push([origin, route]);
        return challenge(usdc, usat);
      },
    });
    assert.deepEqual(requests, [['https://api.example.com', { method: 'GET', path: '/rates' }]]);
    assert.deepEqual(results.map((r) => r.ok), [true, true]);
  });

  it('fails the token the 402 does not offer, and says which', async () => {
    const results = await checkRegistry(added, { read: () => payDoc(), request: async () => challenge(usdc) });
    assert.deepEqual(results.map((r) => r.ok), [true, false]);
    assert.match(results[1].detail, /^USAT: /);
  });

  it('fails every token when the URL does not answer 402, without echoing the response', async () => {
    const results = await checkRegistry(added, {
      read: () => payDoc(),
      request: async () => ({ status: 200, body: '<script>alert(1)</script> | injected' }),
    });
    assert.deepEqual(results.map((r) => r.ok), [false, false]);
    assert.match(results[0].detail, /returned 200 to an unpaid request/);
    assert.ok(!summary(results).includes('script'));
  });

  it('never requests an entry with a problem, a reserved org or a misplaced file', async () => {
    let requested = 0;
    const request = async () => {
      requested++;
      return challenge(usdc, usat);
    };
    const results = await checkRegistry(
      [
        { kind: 'added', fqn: 'late/seller', org: 'late' },
        { kind: 'added', fqn: 'buy/free-money', org: 'buy' },
        { kind: 'added', misplaced: true },
        { kind: 'removed', fqn: 'gone/seller', org: 'gone' },
      ],
      { read: () => payDoc({ extra: '' }), request },
    );
    assert.equal(requested, 0);
    assert.deepEqual(results.map((r) => r.ok), [false, false, false, true]);
    assert.match(results[1].detail, /reserved/);
    assert.ok(RESERVED.has('cencori') && RESERVED.has('chainstack'));
  });

  describe('a changed entry, compared with the base branch', () => {
    const changed = [{ kind: 'changed', fqn: 'late/seller', org: 'late' }];
    const request = async () => challenge(usdc, usat);

    it('passes a change that keeps the origin and the stage', async () => {
      const results = await checkRegistry(changed, {
        read: () => payDoc({ url: 'https://api.example.com/rates?v=2' }),
        readBase: () => payDoc(),
        request,
      });
      assert.deepEqual(results.map((r) => r.ok), [true, true]);
    });

    it('fails a change that points the entry at another origin, before requesting it', async () => {
      let requested = 0;
      const results = await checkRegistry(changed, {
        read: () => payDoc({ url: 'https://attacker.example.net/rates' }),
        readBase: () => payDoc(),
        request: async () => {
          requested++;
          return challenge(usdc, usat);
        },
      });
      assert.equal(requested, 0);
      assert.deepEqual(results.map((r) => [r.ok, r.detail]), [
        [false, '`service_url` moves to another origin; a maintainer confirms this with the seller'],
      ]);
    });

    it('fails a change that drops stage: experimental', async () => {
      const results = await checkRegistry(changed, {
        read: () => payDoc({ extra: '', notice: 'Now a reviewed listing.' }),
        readBase: () => payDoc(),
        request,
      });
      assert.ok(results.some((r) => !r.ok && r.detail === 'only a maintainer lifts `stage: experimental`'));
    });

    it('checks a changed entry with no readable base copy as if it were new', async () => {
      const results = await checkRegistry(changed, {
        read: () => payDoc({ extra: '', notice: 'No notice.' }),
        readBase: () => {
          throw new Error('ENOENT');
        },
        request,
      });
      assert.ok(results.some((r) => !r.ok && r.detail === 'a new listing starts as `stage: experimental`'));
    });

    it('compareWithBase reports nothing when either side does not parse', () => {
      assert.deepEqual(compareWithBase('not a pay doc', payDoc(), 'late/seller'), []);
    });
  });

  it('fails an entry whose file cannot be read', async () => {
    const results = await checkRegistry(added, {
      read: () => {
        throw new Error('ENOENT');
      },
    });
    assert.deepEqual(results.map((r) => [r.ok, r.detail]), [[false, 'the file cannot be read']]);
  });
});

describe('the quoted price', () => {
  const added = [{ kind: 'added', fqn: 'late/seller', org: 'late' }];
  const pay = (cap, rest = "'https://api.example.com/rates?pair=usd-ngn'") =>
    `\`\`\`sh\nbuy curl --max-amount ${cap} ${rest}\n\`\`\``;
  const check = (body, ...accepts) =>
    checkRegistry(added, { read: () => payDoc({ body }), request: async () => challenge(...accepts) });

  it('shows what the 402 asks, per token, in the passing row', async () => {
    const results = await check('Body.', usdc, { ...usat, maxAmountRequired: '25000' });
    assert.deepEqual(results.map((r) => [r.ok, r.detail]), [
      [true, 'USDC: the 402 asks 0.01 on Celo and buy can pay it'],
      [true, 'USAT: the 402 asks 0.025 on Celo and buy can pay it'],
    ]);
    assert.match(summary(results), /the 402 asks 0\.025 on Celo/);
  });

  it('fails an example whose --max-amount is below the quote, and names both numbers', async () => {
    const results = await check(pay('0.001'), usdc, usat);
    assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.detail), [
      'the example pays with `--max-amount 0.001` and the 402 asks 0.01 USDC, so buy would refuse it at the cap',
    ]);
  });

  it('passes the same example at the quoted amount, however the number is written', async () => {
    for (const cap of ['0.01', '0.010', '0.02', '1']) {
      const results = await check(pay(cap), usdc, usat);
      assert.deepEqual(results.map((r) => r.ok), [true, true], cap);
    }
  });

  it('compares exactly, with no rounding', async () => {
    const results = await check(pay('0.009999'), usdc, usat);
    assert.equal(results.filter((r) => !r.ok).length, 1);
  });

  it('holds an example that names a token to that token, and any other to the cheapest listed one', async () => {
    const dearUsat = { ...usat, maxAmountRequired: '20000' };
    const open = await check(pay('0.01'), usdc, dearUsat);
    assert.deepEqual(open.map((r) => r.ok), [true, true]);
    const dearFirst = await check(pay('0.01'), dearUsat, usdc);
    assert.deepEqual(dearFirst.map((r) => r.ok), [true, true]);
    const named = await check(pay('0.01', "--token USAT 'https://api.example.com/rates'"), usdc, dearUsat);
    assert.deepEqual(named.filter((r) => !r.ok).map((r) => r.detail), [
      'the example pays with `--max-amount 0.01` and the 402 asks 0.02 USAT, so buy would refuse it at the cap',
    ]);
  });

  it('does not hold a token the entry does not list against the example', async () => {
    const cheapUsat = { ...usat, maxAmountRequired: '1000' };
    const results = await checkRegistry(added, {
      read: () => payDoc({ assets: 'USDC', body: pay('0.001') }),
      request: async () => challenge(usdc, cheapUsat),
    });
    assert.deepEqual(results.map((r) => r.ok), [true, false]);
    assert.match(results[1].detail, /asks 0\.01 USDC/);
  });

  it('reports one failure for the same cap written twice', () => {
    const offers = [{ symbol: 'USDC', price: '0.01' }];
    assert.equal(capProblems([{ cap: '0.001' }, { cap: '0.001' }], offers).length, 1);
    assert.deepEqual(capProblems([{ cap: '0.001', token: 'USDT' }], offers), []);
  });

  describe('exampleCaps', () => {
    const url = new URL('https://api.example.com/rates');
    const caps = (body) => exampleCaps(body, url);

    it('reads the cap of a buy curl example for service_url, with its query', () => {
      assert.deepEqual(caps("buy curl --max-amount 0.01 'https://api.example.com/rates?pair=usd-ngn'"), [
        { cap: '0.01', token: undefined },
      ]);
      assert.deepEqual(caps('npx --yes @celo/buy curl --max-amount=0.5 https://api.example.com/rates'), [
        { cap: '0.5', token: undefined },
      ]);
    });

    it('reads a command that continues over several lines, and its --token', () => {
      const body = "buy curl --token usat --max-amount 0.01 -X POST \\\n  -d '{}' \\\n  'https://api.example.com/rates'";
      assert.deepEqual(caps(body), [{ cap: '0.01', token: 'USAT' }]);
    });

    it('leaves alone a placeholder, another route, another origin and a quote', () => {
      assert.deepEqual(caps('buy curl --max-amount <quoted amount> https://api.example.com/rates'), []);
      assert.deepEqual(caps('buy curl --max-amount 0.001 https://api.example.com/other'), []);
      assert.deepEqual(caps('buy curl --max-amount 0.001 https://api.example.org/rates'), []);
      assert.deepEqual(caps('buy quote https://api.example.com/rates\nThe cap is --max-amount 0.001.'), []);
      assert.deepEqual(caps('buy curl --max-amount 0.001 not-a-url'), []);
      assert.deepEqual(caps('Pass --max-amount 0.001 when you pay https://api.example.com/rates today.'), []);
    });
  });
});

describe('the scheduled run over every entry', () => {
  it('lists every <org>/<name> that holds a PAY.md, in order, and nothing else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-'));
    for (const fqn of ['zed/one', 'late/seller', 'late/another', 'empty/dir', 'Bad_Org/x']) {
      mkdirSync(join(dir, 'providers', fqn), { recursive: true });
      if (fqn !== 'empty/dir') writeFileSync(join(dir, 'providers', fqn, 'PAY.md'), payDoc({ fqn }));
    }
    writeFileSync(join(dir, 'providers', 'README.md'), 'not an entry');
    assert.deepEqual(listedEntries(dir), [
      { kind: 'listed', fqn: 'late/another', org: 'late' },
      { kind: 'listed', fqn: 'late/seller', org: 'late' },
      { kind: 'listed', fqn: 'zed/one', org: 'zed' },
    ]);
  });

  it('checks a listed entry as it stands: no experimental stage is asked of it', async () => {
    const results = await checkRegistry([{ kind: 'listed', fqn: 'late/seller', org: 'late' }], {
      read: () => payDoc({ extra: '', notice: 'A reviewed listing.' }),
      request: async () => challenge(usdc, usat),
    });
    assert.deepEqual(results.map((r) => r.ok), [true, true]);
  });

  it('reports a listed entry whose price moved above its example', async () => {
    const results = await checkRegistry([{ kind: 'listed', fqn: 'late/seller', org: 'late' }], {
      read: () => payDoc({ body: "buy curl --max-amount 0.001 'https://api.example.com/rates'" }),
      request: async () => challenge(usdc, usat),
    });
    assert.equal(results.filter((r) => !r.ok).length, 1);
  });

  it('quotes at most ten entries for a pull request, and all of them when told to', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ kind: 'listed', fqn: `late/seller-${i}`, org: 'late' }));
    const options = { read: (fqn) => payDoc({ fqn }), request: async () => challenge(usdc, usat) };
    const capped = await checkRegistry(many, options);
    assert.equal(capped.filter((r) => !r.ok).length, 2);
    const all = await checkRegistry(many, { ...options, limit: Infinity });
    assert.equal(all.filter((r) => !r.ok).length, 0);
    assert.equal(all.length, 24);
  });
});

// The entries in this repository are what the next gateway deploy serves, so
// each one has to parse and pass the offline rules as it stands.
describe('the entries in registry/providers', () => {
  const root = new URL('../registry/providers/', import.meta.url);
  const entries = readdirSync(root, { withFileTypes: true })
    .filter((org) => org.isDirectory())
    .flatMap((org) =>
      readdirSync(new URL(`${org.name}/`, root), { withFileTypes: true })
        .filter((name) => name.isDirectory())
        .map((name) => `${org.name}/${name.name}`),
    );

  it('holds at least the sellers listed so far, and no reserved org', () => {
    assert.ok(entries.length >= 5, entries.join(', '));
    assert.deepEqual(entries.filter((fqn) => RESERVED.has(fqn.split('/')[0])), []);
  });

  for (const fqn of entries) {
    it(`${fqn} parses and passes the offline rules`, () => {
      const content = readFileSync(new URL(`${fqn}/PAY.md`, root), 'utf8');
      assert.equal(parsePayDoc(content, fqn).fqn, fqn);
      assert.deepEqual(readEntry(content, fqn, { added: false }).problems, []);
    });
  }
});
