/*! Styx SDK loader 2.1.0. It frames styx.cash for one link payment or one claim and reports a status; it holds no
 * protocol code, no key, no balance and no link. The same file is served at https://styx.cash/embed/v2/styx.js. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Styx = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var DEFAULT_BASE = "https://styx.cash";
  var V = 2;
  /** the frame may write the link to the clipboard and open the share sheet; nothing else is delegated to it */
  var FRAME_ALLOW = "clipboard-write; web-share";
  var ID = /^[a-z][a-z0-9-]{1,31}$/;
  var SECRET = /^[A-Za-z0-9_-]{43}$/;
  var STATUSES = ["sent", "claimed", "cancelled", "refused", "failed"];

  function originOf(url) {
    return new URL(url).origin;
  }

  /** an outcome known at once, shaped like a frame's */
  function settled(status) {
    var p = Promise.resolve({ status: status });
    p.close = function () {};
    return p;
  }

  function newId() {
    var bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += ("0" + bytes[i].toString(16)).slice(-2);
    return out;
  }

  var OVERLAY =
    "position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;justify-content:center;" +
    "background:rgba(5,5,7,.72)";
  var BOX = "position:relative;width:min(440px,100vw);height:min(680px,100vh);background:#0a0a0c;border-radius:14px;overflow:hidden";
  var CLOSE =
    "position:absolute;top:6px;right:8px;z-index:1;width:32px;height:32px;border:0;border-radius:16px;cursor:pointer;" +
    "font:20px/32px ui-sans-serif,system-ui,sans-serif;color:#eae7df;background:rgba(255,255,255,.08)";
  var FRAME = "display:block;width:100%;height:100%;border:0;background:#0a0a0c";
  /** inline (a container given): the frame takes the container's width and the height it says it needs */
  var INLINE_FRAME = "display:block;width:100%;height:160px;border:0;background:transparent";
  var MAX_HEIGHT = 2000;
  /** an amount update leaves this long after the last change (typing in the partner's amount field) */
  var AMOUNT_DEBOUNCE_MS = 600;

  /** the frame's height message, exactly { type, v, height } with a whole number of px; null for anything else */
  function heightOf(d) {
    var keys = Object.keys(d).sort();
    if (keys.length !== 3 || keys[0] !== "height" || keys[1] !== "type" || keys[2] !== "v") return null;
    var h = d.height;
    return typeof h === "number" && h % 1 === 0 && h >= 0 && h <= MAX_HEIGHT ? h : null;
  }

  /**
   * Frames /embed/<integrator> on styx.cash, hands it one request once it says it is ready, and resolves with the
   * frame's final status, nothing else: { status: "sent" | "claimed" | "cancelled" | "refused" | "failed" }, or
   * "closed" when the frame was closed before any.
   */
  function openFrame(options, request) {
    var base = originOf(options && options.base ? options.base : DEFAULT_BASE);
    var integrator = String(options && options.integrator);
    if (!ID.test(integrator)) return settled("refused");
    var id = newId();
    var mode = request.mode;
    request.type = "styx:open";
    request.v = V;
    request.id = id;
    var inline = !!(options.container && options.container.appendChild);
    var frame = document.createElement("iframe");
    // inline: the frame's compact layout, made to sit in the partner's own card
    frame.src = base + "/embed/" + integrator + (inline ? "?layout=inline" : "");
    frame.setAttribute("allow", FRAME_ALLOW);
    frame.title = "Styx";
    frame.setAttribute("style", inline ? INLINE_FRAME : FRAME);
    var holder;
    if (inline) {
      holder = frame;
      options.container.appendChild(frame);
    } else {
      holder = document.createElement("div");
      holder.setAttribute("style", OVERLAY);
      var box = document.createElement("div");
      box.setAttribute("style", BOX);
      var close = document.createElement("button");
      close.type = "button";
      close.setAttribute("aria-label", "Close");
      close.setAttribute("style", CLOSE);
      close.textContent = "×";
      close.addEventListener("click", function () {
        finish({ status: "closed" });
        remove();
      });
      box.appendChild(close);
      box.appendChild(frame);
      holder.appendChild(box);
      // a claim page calls claimLink from its head, before the body exists: the overlay waits for it
      if (document.body) document.body.appendChild(holder);
      else
        document.addEventListener("DOMContentLoaded", function () {
          if (request) document.body.appendChild(holder);
        });
    }
    var asked = false;
    var resolved = false;
    var debounce = null;
    var resolveOut;
    var out = new Promise(function (r) {
      resolveOut = r;
    });
    function finish(outcome) {
      if (resolved) return;
      resolved = true;
      resolveOut(outcome);
    }
    function remove() {
      if (debounce) clearTimeout(debounce);
      window.removeEventListener("message", onMessage);
      if (holder.parentNode) holder.parentNode.removeChild(holder);
      // the claim secret, if any, goes with the frame
      request = null;
    }
    function onMessage(e) {
      // only this frame, and only from the Styx origin
      if (e.source !== frame.contentWindow || e.origin !== base) return;
      var d = e.data;
      if (!d || typeof d !== "object" || d.v !== V) return;
      if (d.type === "styx:ready" && !asked && request) {
        asked = true;
        frame.contentWindow.postMessage(request, base);
        // the frame has it; this page keeps no copy
        request = null;
      } else if (d.type === "styx:size" && inline) {
        // the height alone: the frame keeps it the same whatever the user's state, and it carries nothing else
        var h = heightOf(d);
        if (h !== null) frame.style.height = h + "px";
      } else if (d.type === "styx:status" && d.id === id) {
        // rebuilt here: whatever else a message carried never reaches the page
        if (d.status === "closed") {
          finish({ status: "closed" });
          remove();
        } else if (STATUSES.indexOf(d.status) >= 0) {
          finish({ status: d.status });
        }
      }
    }
    window.addEventListener("message", onMessage);
    out.close = function () {
      finish({ status: "closed" });
      remove();
    };
    /**
     * A new amount for this payment, before it is sent (the partner's amount field changed). The frame shows it at
     * once, proves again and wakes its confirm only a second later; during or after the send it ignores it.
     */
    out.setAmount = function (amount) {
      if (mode === "claim" || resolved) return;
      var a = String(amount);
      // not handed to the frame yet: the request itself carries it
      if (request) {
        request.amount = a;
        return;
      }
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(function () {
        debounce = null;
        if (!resolved && frame.contentWindow) frame.contentWindow.postMessage({ type: "styx:amount", v: V, id: id, amount: a }, base);
      }, AMOUNT_DEBOUNCE_MS);
    };
    return out;
  }

  /**
   * A private link payment of `amount` SOL from the user's Styx balance on your site. The link is shown and shared
   * inside the frame (Copy, the share sheet); your page never receives it. Resolves when the payment landed
   * ({ status: "sent" }) or did not go; the frame stays open until the user closes it.
   *   payLink({ integrator: "<your id>", amount: "0.5", container?: element })
   * With `container`, the frame sits inline in it (your card, in place of your own send button): its compact layout,
   * your container's width, the height the frame asks for. Its own "Pay <amount> SOL privately" button is the one that
   * pays, behind its confirm. To change the amount before the payment, call setAmount("0.7") on what payLink returned.
   */
  function payLink(options) {
    return openFrame(options, { mode: "link", amount: String(options && options.amount) });
  }

  /**
   * A private payment of `amount` SOL to `to`, a Styx address or a Styx payment request (raw, or its styx.cash/pay link),
   * from the user's Styx balance on your site. The frame shows both and the user confirms there; a public Solana wallet
   * is refused. Resolves with { status: "sent" } once it landed, or another status.
   *   send({ integrator: "<your id>", amount: "0.5", to: "<Styx address or request>", container?: element })
   */
  function send(options) {
    return openFrame(options, { mode: "send", amount: String(options && options.amount), to: String(options && options.to) });
  }

  /**
   * Your claim page (<your origin>/r): reads the link's secret after its own "#", removes it from the address bar
   * and the history entry at once, and frames the claim into the user's Styx balance on your site.
   *   claimLink({ integrator: "<your id>", container?: element })   -> { status: "claimed" | ... }
   * Call it first thing on that page: until then the secret sits in the page's URL.
   */
  function claimLink(options) {
    var secret = location.hash.replace(/^#/, "");
    if (location.hash) history.replaceState(history.state, "", location.pathname + location.search);
    if (!SECRET.test(secret)) return settled("refused");
    return openFrame(options, { mode: "claim", secret: secret });
  }

  var STYLE =
    ":host{display:inline-block}" +
    "button{font:600 14px/1 ui-sans-serif,system-ui,sans-serif;letter-spacing:.02em;color:#eae7df;background:#0a0a0c;" +
    "border:1px solid #39c5bb;border-radius:10px;padding:12px 18px;cursor:pointer;display:inline-flex;gap:8px;align-items:center}" +
    "button:hover{background:#101014}button:disabled{opacity:.6;cursor:default}" +
    "i{width:8px;height:8px;border-radius:50%;background:#39c5bb;display:inline-block}";

  /**
   * Draws the Styx button inside `element` (its own shadow root, so the page's styles do not reach it). A click opens
   * payLink for { integrator, amount }, or send when `to` is given; onStatus gets the status. Returns { destroy }.
   */
  function mount(element, options) {
    var shadow = element.shadowRoot || element.attachShadow({ mode: "open" });
    while (shadow.firstChild) shadow.removeChild(shadow.firstChild);
    var style = document.createElement("style");
    style.textContent = STYLE;
    var button = document.createElement("button");
    button.type = "button";
    var dot = document.createElement("i");
    button.appendChild(dot);
    button.appendChild(document.createTextNode(options.label || (options.to ? "Pay privately with Styx" : "Send a private link with Styx")));
    shadow.appendChild(style);
    shadow.appendChild(button);
    function onClick() {
      button.disabled = true;
      (options.to ? send(options) : payLink(options)).then(function (outcome) {
        button.disabled = false;
        if (typeof options.onStatus === "function") options.onStatus(outcome);
      });
    }
    button.addEventListener("click", onClick);
    return {
      destroy: function () {
        button.removeEventListener("click", onClick);
        while (shadow.firstChild) shadow.removeChild(shadow.firstChild);
      },
    };
  }

  return { payLink: payLink, send: send, claimLink: claimLink, mount: mount };
});
