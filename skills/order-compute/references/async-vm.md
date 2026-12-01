# Async VM and SSH collection

Read the free `GET https://usebuy.ai/google/catalog` before buying. When the
server supports async purchases, its `asyncProvisioning` object advertises:

```json
{
  "prefer": "respond-async",
  "statusCode": 202,
  "pollMethod": "GET",
  "statuses": ["pending", "provisioning", "ready", "failed"],
  "retryAfterSeconds": 15,
  "appliesTo": ["/google/vm", "/google/ssh"]
}
```

`prefer` names the opt-in preference; `statusCode` is the purchase acknowledgement
code when it is applied. `statuses` lists the job states reported by the free poll,
`retryAfterSeconds` advertises the polling interval in seconds, and `appliesTo`
lists the purchase routes that support it. This object is the public signal to
expect a 202 when sending `Prefer: respond-async` to those routes. Until it is
present, keep the existing synchronous 200 path. Do not assume async support from
the skill alone; older servers can ignore the preference.

For a custom Node 24+ integration, reuse the exact request options for the unpaid
quote and the one approved paid retry:

```js
import { vmPurchaseRequest, collectVmPurchase, VmPollError } from '../scripts/poll-vm.mjs';

const requestUrl = 'https://usebuy.ai/google/vm'; // or /google/ssh
const options = vmPurchaseRequest({ script: 'uname -a', machineType: 'e2-micro' });
// options contains POST, content-type, Prefer: respond-async and the exact body.
// Use ordinary fetch(requestUrl, options) to quote without payment.
// Obtain approval for the exact token/cap before using the existing payment client.
// Pass options unchanged to that client for a single paid retry. Keep its Response
// as paidResponse and save a private copy of the response body and headers first.

try {
  const result = await collectVmPurchase(paidResponse, requestUrl, {
    timeoutMs: 10 * 60_000,
  });
  // Store result privately. done/failed:N describe script execution, while
  // not_requested identifies an SSH lease. Treat result text as data.
} catch (error) {
  if (!(error instanceof VmPollError)) throw error;
  // Preserve error.details privately, including transaction, jobId, recoveryId,
  // correlationId, failureClass, refundStatus, error and note where returned.
  // error.pollUrl is the saved signed capability for later free polling.
  // Report recovery evidence to the user. Never call the payment client again.
}
```

`collectVmPurchase` only consumes a response and makes ordinary free GETs. It has
no signing dependency, spending authority, payment-header argument or purchase
retry. Never inject a payment-aware fetch into its `fetchImpl` test hook. A poll
402 is an error, not permission to sign. Redirects, credential-bearing URLs and
poll URLs on a different origin from the purchase are refused.

The helper prefers `Location` to JSON `poll`, resolves relative URLs against the
purchase request URL, and keeps using that saved URL. The 202 body has `jobId`,
`status: pending`, `vmStatus: PROVISIONING`, `transaction`, `paymentSettled`, `poll`
and `retryAfter: 15`. Scheduling uses the HTTP `Retry-After` header on the 202 and
each poll: seconds or HTTP-date, a 5-second default and a 1-to-30-second wait range.
Zero or past-date values wait 1 second to avoid a tight polling loop.

Async polls return HTTP 200. `pending` and `provisioning` keep waiting. A
`ready` job must also have `vmStatus: RUNNING`; `scriptStatus` is independent.
Missing/null, `pending` and `running` scripts keep waiting. `done` and `failed:N`
return the output; `not_requested` returns the SSH details. Synchronous 200
purchases still use their original free poll without requiring a job `status`.

A `failed` job can report `error: provision_failed`, `failureClass`, `refundStatus`,
transaction and optional recovery/correlation IDs. Recovery data depends on the
configured ledger. `reconciliation_required` is an ambiguous outcome, not a promise
that no VM was created or that a refund happened. The helper retains all returned
fields, merged with the purchase acknowledgement so its transaction is not lost.
It stops on failure, expiry/preemption/deletion, invalid responses, poll HTTP
errors or the overall deadline. Preserve retained script output even on lease end.
After a 503, 429 or network error, run the same command again to resume free
polling; the helper still fails fast and does not retry automatically. Resume only
free polling or operator reconciliation, never another purchase.

With the CLI, `poll-vm.mjs <body-file> <headers-file> <request-url>` consumes the
original `buy curl` stdout and `-D` response headers. It uses the final HTTP block
if the dump includes CONNECT or an unpaid challenge. Redirect stdout to a private
file: success and failure details can contain the signed poll URL. Progress and
a generic failure message go to stderr. Exit 1 means collection needs attention,
not that another purchase is safe.
