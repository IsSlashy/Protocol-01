import { cardAlt, cardSize, renderClaimCard } from "./_og/card";

/* The Open Graph image of /claim: one static card for every link, nothing from the payment (./_og/card.tsx). */
export const size = cardSize;
export const contentType = "image/png";
export const alt = cardAlt;

export default function Image() {
  return renderClaimCard();
}
