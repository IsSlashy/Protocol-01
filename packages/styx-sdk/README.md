# @styx-cash/sdk: the Styx SDK loader (v2.1)

Lets your users send private SOL links from their Styx balance on your site, and claim them back on your site. This
package is only the loader. It frames a styx.cash page for one link payment or one claim and tells your page a
status. The balance, the proof, the payment and the link all stay inside that frame, on styx.cash. This file holds
no protocol code, no key, no balance and no link.

Status: Solana devnet only, with test SOL. Styx has not been audited. Your site must be on the Styx integrator list:
an id, your exact origins, a return URL and your claim page. A frame of another site shows nothing.

```sh
npm i @styx-cash/sdk
```

## Your origin

Styx frames itself only for the exact origins on your entry: one scheme, host and port, https. Another origin is
refused, a subdomain or the bare domain included (with `https://www.example.com` listed, `https://example.com` and
`https://pay.example.com` get nothing). Your pages must allow `https://styx.cash` in their content security policy:
`script-src` for the hosted loader, and `frame-src` and `child-src` for the frame.

## What your page learns

Only a status, never the user's balance, notes, keys, words, Styx address or link:

| status | meaning |
| --- | --- |
| `sent` | the payment landed (for a link, the user shares it from the frame) |
| `claimed` | the claim landed in the user's Styx balance on your site |
| `cancelled` | the user stopped it in the frame |
| `refused` | the frame could not take the request (an unknown id, a bad amount, a damaged link) |
| `failed` | it did not go through |
| `closed` | the frame was closed before any of the above (a payment already leaving can still land) |

## Send a link

```html
<script src="https://styx.cash/embed/v2/styx.js" integrity="sha384-YWAYXzMo8whQfNbI8L7GLMTJ7s3r5n6eHP6+dnT0CL57TrgB6hPnmbseOOoAYqHo" crossorigin="anonymous"></script>
<script>
  Styx.payLink({ integrator: "<your id>", amount: "0.5" }).then(function (o) { console.log(o.status); });
</script>
```

The user pays from their Styx balance on your site, then copies or shares the link inside the frame. Pin the file
with its `integrity` hash: the one above is version 2.1.0, the same file as this package's `styx.js`; the Styx team
publishes the hash of each version.

With npm, the same file, typed (`styx.d.ts`):

```ts
import { payLink } from "@styx-cash/sdk";

sendButton.addEventListener("click", async () => {
  const { status } = await payLink({ integrator: "<your id>", amount: "0.5" });
  if (status === "sent") showSent();
});
```

## Inline in your card

```js
var pay = Styx.payLink({ integrator: "<your id>", amount: "0.01", container: document.querySelector("#styx-box") });
amountField.addEventListener("input", function () { pay.setAmount(amountField.value); });
```

With `container`, the frame sits in your own card instead of an overlay. Hide your own send button while it is there:
the frame's "Pay 0.01 SOL privately" is the button that pays, behind its confirm, and the link, its Copy (a short
message with the link) and its Share stay in the frame. The frame takes the container's width and tells the loader
only its height, which does not change with the user's state.

`setAmount` changes the amount before the payment: the loader sends it 600 ms after the last change, and the frame
shows it, proves again and wakes its button only a second later, so a click right after a change is refused and said.
During or after the payment a change is ignored.

Keep the container out of CSS effects that hide it from the browser's visibility check: no `perspective`, `filter`,
`opacity` below 1 or 3D transform on it or on any ancestor. Chromium then reports the frame as not visible and its
button never wakes: the frame says so in the console, and after two seconds tells the user "This page covers the Styx
window, so it cannot pay here." with a button that opens the same payment on styx.cash in a new tab.

## Pay a Styx address or request

```js
Styx.send({ integrator: "<your id>", amount: "0.5", to: "<a Styx address or a Styx payment request>" });
```

The frame shows the amount and the recipient, and the user confirms there. A public Solana wallet as `to` is refused:
paying one would show the amount and the receiver on chain.

## Your claim page

Serve `https://<your origin>/r` with the loader and call, before anything else on that page:

```js
Styx.claimLink({ integrator: "<your id>" }).then(function (o) { if (o.status === "claimed") showDone(); });
```

A link is a bearer secret, like cash: whoever opens it can claim it. Its secret is the part after the `#`, which no
browser sends to your server. The loader reads it, removes it from the address bar and the history at once, and
hands it to the frame. Until then it sits in your page's URL, so that page must load no analytics, tag manager or
other third-party script, and must not read `location.hash` itself.

## What the user sees

The frame shows your name. A payment's confirm button wakes once the frame has been shown and focused for one second,
and your page cannot press it. The user's balance on your site is kept by styx.cash in storage of its own for your
site; the 24 words are never shown in the frame.
