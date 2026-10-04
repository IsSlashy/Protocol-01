import { cardAlt, cardSize, renderClaimCard } from "./_og/card";

/* The X card of /claim: the same image as opengraph-image.tsx, declared so X gets an explicit twitter:image. */
export const size = cardSize;
export const contentType = "image/png";
export const alt = cardAlt;

export default function Image() {
  return renderClaimCard();
}
