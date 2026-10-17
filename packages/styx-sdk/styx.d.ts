/*! @styx-cash/sdk 2.1.0: the types of the Styx SDK loader (styx.js). The loader frames styx.cash for one private
 * payment or one claim and tells your page a status, nothing else. */

/** Everything your page learns about a payment or a claim. */
export type StyxStatus = "sent" | "claimed" | "cancelled" | "refused" | "failed" | "closed";

export interface StyxOutcome {
  status: StyxStatus;
}

/**
 * What every frame takes. Your look in the frame (colours, face, corners, a filled main button, a logo) is your
 * integrator entry on styx.cash, never a loader option: nothing your page sends can restyle the frame.
 */
export interface StyxFrameOptions {
  /** your id on the Styx integrator list: lower case, 2 to 32 characters */
  integrator: string;
  /** another Styx origin than https://styx.cash, for a test build; the default is styx.cash */
  base?: string;
  /**
   * Inline: the frame sits in this element (your card) in its compact layout, with the element's width and the height
   * the frame asks for. Absent: the frame opens over your page with its own close button.
   */
  container?: Element;
}

export interface StyxPayLinkOptions extends StyxFrameOptions {
  /** SOL, as text like "0.25" (up to 9 decimals) */
  amount: string | number;
}

export interface StyxSendOptions extends StyxPayLinkOptions {
  /** a Styx address or a Styx payment request (raw, or its styx.cash/pay link); a public Solana wallet is refused */
  to: string;
}

export type StyxClaimOptions = StyxFrameOptions;

/**
 * One frame on your page. It resolves once with the outcome; there is no event stream: statuses come as this outcome
 * (or mount's onStatus).
 */
export interface StyxFrame extends Promise<StyxOutcome> {
  /** removes the frame; resolves with "closed" if nothing else came first */
  close(): void;
  /**
   * A new amount for this payment, before it is sent: sent to the frame 600 ms after the last call; the frame shows
   * it, proves again and wakes its button a second later; during or after the payment it is ignored. Absent on an
   * outcome known at once (an integrator id off the list, a claim page with no link: "refused").
   */
  setAmount?(amount: string | number): void;
}

export interface StyxMountOptions extends StyxFrameOptions {
  amount: string | number;
  /** given: the button pays this Styx address or request (send); absent: it makes a link (payLink) */
  to?: string;
  /** the button's text; absent: "Send a private link with Styx" or "Pay privately with Styx" */
  label?: string;
  /** each outcome of a click on the button */
  onStatus?: (outcome: StyxOutcome) => void;
}

export interface StyxMounted {
  destroy(): void;
}

/** A private link payment of `amount` SOL from the user's Styx balance on your site; the link stays in the frame. */
export declare function payLink(options: StyxPayLinkOptions): StyxFrame;
/** A private payment of `amount` SOL to a Styx address or request, shown and confirmed in the frame. */
export declare function send(options: StyxSendOptions): StyxFrame;
/** Your claim page (/r): reads the link after its own "#", wipes it from the address bar, frames the claim. */
export declare function claimLink(options: StyxClaimOptions): StyxFrame;
/** Draws the Styx button inside `element` (its own shadow root); a click opens payLink, or send when `to` is given. */
export declare function mount(element: Element, options: StyxMountOptions): StyxMounted;

export interface StyxLoader {
  payLink: typeof payLink;
  send: typeof send;
  claimLink: typeof claimLink;
  mount: typeof mount;
}

declare global {
  interface Window {
    /** set by the hosted loader <script src="https://styx.cash/embed/v2/styx.js"> */
    Styx: StyxLoader;
  }
}
