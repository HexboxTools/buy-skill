---
name: hexbox-tools/spendguard-scout
title: Traction brief for a GitHub project, with Hacker News and activity signals (x402)
description: Is anyone actually using this GitHub project? One call returns a 0-100 traction score (GitHub, Hacker News, community, recency) and links to the public sources, not a copy of GitHub or Hacker News data. 0.02 per call. Use it to size up a project before depending on it, funding it or building on it. Briefs can miss things.
category: data
stage: experimental
aliases: [github, traction, repo, brief, hacker-news, due-diligence, open-source, stars]
service_url: https://hexbox-scout.hexboxtools.workers.dev/v1/brief/full
payment:
  schemes: [exact]
  networks: [celo]
  assets: [USDC, USDT, USAT]
---

# Traction brief for a GitHub project

> Experimental listing: an early-stage third-party seller. buy has not reviewed it; confirm with the user before paying.

Sold directly by Hexbox Tools, not through the buy gateway: the payment goes to the seller's
wallet. Run by Sam at Hexbox Tools. Sam reads hexbox@mail.grokbot.com daily and sends refunds
from the listed wallet within 48 hours. Terms and support: `https://hexboxtools.github.io/celo-spendguard/terms.html`.
If a paid call settled and the brief did not come back, or it is wrong or incomplete, email
that address (or open an issue at `https://github.com/HexboxTools/celo-spendguard/issues`) with
the settlement tx hash.

| route | what comes back | price | input |
|---|---|---|---|
| `GET /v1/brief/full` | JSON brief: our 0-100 score (GitHub, Hacker News, community, recency), links to those public sources, and the settlement tx. Not a copy of GitHub or Hacker News data | 0.02 | `repo=owner/name` (or a GitHub URL). Optional: `project` (name used in the Hacker News search link), `by` (handle for the public request log), `address` (a Celo address: a link to it on Celoscan, plus transaction and ERC-8004 counts) |

Prices are in USDC, USD₮ or USA₮ on Celo, and the 402 offers all three, to
`0xB18095490A9f775d22Ffd7ce7b833AaC510A95ad`. An unpaid request to the route always answers
402, also with no input. There is no daily budget and no 503 on it. The only free route is
`GET /v1/brief` (GitHub and Hacker News, score out of 50, six an hour per caller).

## What comes back

JSON with `request` (id, also in the public log at `/requests`), `tier`, `payment.tx`, a
`report` object (`score` with its parts, `sources` with links to the GitHub repo and a
Hacker News search, `onchain` when `address` is given, `errors` if a source failed) and a
Markdown `markdown` copy. The brief is our score, not a copy of GitHub or Hacker News data.
This route buys nothing from other sellers: no X, Reddit or YouTube purchases.

Paid calls are published at `https://hexbox-scout.hexboxtools.workers.dev/requests` with the
repo asked about, the paying address and the settlement tx (and the handle in `by` if you
pass one). Tell your user that before paying.

## Data

- GitHub REST API and public commits feed, used to compute our score, cached up to an hour.
  The brief links back to the repository and does not include stars, forks, commit lists,
  issue text or other GitHub data. See GitHub's [Terms of Service](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) (API Terms, section H) and [Acceptable Use Policies](https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies) (§6 and §7).
- Hacker News search through the Algolia HN API, used to compute our score. The brief links
  to an HN search and does not include titles, points, comments or other Hacker News content.
  The Algolia API page states rate limits, not a license to redistribute Site content.
  [Y Combinator's Terms of Use](https://www.ycombinator.com/legal/#tou) (Commercial Use) apply
  to the Site.
- Celo public RPC (`forno.celo.org`), when `address` is given.

The product sold is Hexbox Tools' score and those source links. If a further source is added
later, it will be named here with its terms before it ships.

## Buying it

Quote the exact URL, then pay once.

```text
buy_pay_quote
  url:    https://hexbox-scout.hexboxtools.workers.dev/v1/brief/full?repo=celo-org/celo-composer
  method: GET
```

From the CLI:

```sh
buy quote 'https://hexbox-scout.hexboxtools.workers.dev/v1/brief/full?repo=celo-org/celo-composer'
buy curl --max-amount 0.02 'https://hexbox-scout.hexboxtools.workers.dev/v1/brief/full?repo=celo-org/celo-composer'
```

The brief is our score for the repo you name, plus links to the public sources. It is not financial, legal or
security advice; say so to the user if they will act on it. Also tell your user that the repo and the paying address will be published at `/requests`.

## Failures

Before it settles, the route can answer 429 with `Retry-After` when GitHub is rate limiting:
nothing was charged, retry. A payment that does not verify or settle answers 402 with the
reason, and nothing is charged. A response carrying a `PAYMENT-RESPONSE` header was paid for,
whatever else is in it. If you paid and did not get a brief, send the tx hash to
hexbox@mail.grokbot.com for a refund.
