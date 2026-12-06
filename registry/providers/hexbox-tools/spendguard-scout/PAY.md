---
name: hexbox-tools/spendguard-scout
title: Traction brief for a GitHub project, with Hacker News and activity signals (x402)
description: Is anyone actually using this GitHub project? One call returns a JSON brief for a repo: stars, forks, commits in 30 days, contributors, latest release, issues and PRs touched in 30 days, Hacker News stories and points (including stories that link to the repo), recency, and a 0-100 score. 0.02 per call. Use it to size up a project before depending on it, funding it or building on it. Public data only; briefs can miss things.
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
wallet. Terms and support: `https://hexboxtools.github.io/celo-spendguard/terms.html`.
Contact: hexbox@mail.grokbot.com. Refunds: if a paid call settled and the brief did not come
back, or it is wrong or incomplete, email that address (or open an issue at
`https://github.com/HexboxTools/celo-spendguard/issues`) with the settlement tx hash and Hexbox
Tools refunds the full 0.02 to the paying address.

| route | what comes back | price | input |
|---|---|---|---|
| `GET /v1/brief/full` | JSON brief for one GitHub repo: GitHub facts, community and release activity, Hacker News mentions, score out of 100, and the settlement tx | 0.02 | `repo=owner/name` (or a GitHub URL). Optional: `project` (name to search Hacker News for), `by` (handle for the public request log), `address` (a Celo address: transactions sent and ERC-8004 identities owned) |

Prices are in USDC, USD₮ or USA₮ on Celo, and the 402 offers all three, to
`0xB18095490A9f775d22Ffd7ce7b833AaC510A95ad`. An unpaid request to the route always answers
402, also with no input. There is no daily budget and no 503 on it. The only free route is
`GET /v1/brief` (GitHub and Hacker News, score out of 50, six an hour per caller).

## What comes back

JSON with `request` (id, also in the public log at `/requests`), `tier`, `payment.tx`, a
`report` object (`score` with its parts, `github`, `hackerNews`, `onchain` when `address` is
given, `errors` listing any source that failed) and a Markdown `markdown` copy. Every number
is a count from a public source, not an opinion.

## Data

- GitHub REST API and public commits feed: repository metadata, per request, cached up to an
  hour. Used under GitHub's terms of service, and the brief returns counts and scores, not
  repository contents or bulk data.
- Hacker News search through the Algolia HN API: public, per request. Titles, points and links
  only, at most three.
- Celo public RPC (`forno.celo.org`), when `address` is given.

The brief is a summary computed by Hexbox Tools from those sources. Hexbox Tools does not resell
bulk data from any of them.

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

The brief is public-source counts for the repo you name. It is not financial, legal or
security advice; say so to the user if they will act on it.

## Failures

Before it settles, the route can answer 429 with `Retry-After` when GitHub is rate limiting:
nothing was charged, retry. A payment that does not verify or settle answers 402 with the
reason, and nothing is charged. A response carrying a `PAYMENT-RESPONSE` header was paid for,
whatever else is in it. If you paid and did not get a brief, send the tx hash to
hexbox@mail.grokbot.com for a refund.
