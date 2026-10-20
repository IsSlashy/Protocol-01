"use client";

import { useId } from "react";
import "./ferry.css";

/**
 * framedesign-2026-10-20 (founder): every wait of the frame and its tab shows the ferryman, the white glowing figure he
 * chose, traced from his image: the figure and the boat as one path, the oar as its own stroke so it can row from the
 * hands. It moves as ferry.css says (stands still with reduced motion); its glow is an SVG filter inside its own box.
 * Never put it around the confirm button: it sits beside a status line, or inside a button that is already busy.
 */
const FIGURE =
  "M99.2 48.1C99.3 46.9 98.8 47.4 98.6 47.2C98.3 47.1 98.9 46.4 97.6 47.2C96.3 48 93.5 50.9 91 52.2C88.6 53.4 84.8 54.4 82.9 54.8C81 55.2 80.8 55.1 79.8 54.7C78.8 54.3 77.9 53.7 76.8 52.5C75.7 51.2 74.3 49.2 73.3 47.2C72.3 45.3 72.2 46.7 70.9 40.9C69.7 35.2 67.6 19 65.8 12.6C63.9 6.2 61.2 4.4 59.7 2.4C58.3 0.5 58 0.9 57 0.8C55.9 0.8 54.7 1.1 53.6 2C52.5 2.8 50.6 4.9 50.5 5.7C50.4 6.6 52.2 6.3 53 7.2C53.8 8 55.2 9.4 55.2 10.9C55.2 12.4 53.5 15.1 52.9 16.3C52.2 17.4 52.3 17.3 51.3 17.8C50.2 18.3 47.5 18.7 46.6 19.2C45.6 19.7 45.5 20 45.4 20.7C45.4 21.4 45.6 22.9 46.2 23.5C46.8 24.1 48.3 23.2 49.1 24.3C49.9 25.4 50.4 28.9 51 30.1C51.7 31.3 52.8 30.1 53 31.8C53.2 33.5 52.6 37.9 52.2 40.3C51.8 42.7 51.4 44.4 50.8 46.4C50.1 48.4 49.3 50.7 48.4 52.2C47.6 53.8 46.5 55 45.7 55.7C44.8 56.3 45.1 56.4 43.2 56.3C41.3 56.3 37.4 55.9 34.2 55.4C31.1 54.9 26.3 54 24.3 53.4C22.3 52.8 23.1 52 22.2 51.8C21.3 51.5 20.9 52.6 18.7 51.8C16.6 51 11.9 48.8 9.2 46.8C6.5 44.8 3.8 41 2.5 39.8C1.2 38.6 1.6 39.6 1.3 39.8C1.1 39.9 0.7 39.7 0.8 40.7C1 41.8 1.5 44.3 2.1 46.1C2.8 47.8 2.8 48.7 4.7 51.3C6.6 53.9 9.6 59.3 13.5 61.8C17.5 64.3 23.5 65.2 28.5 66.2C33.4 67.3 36.4 67.8 43.4 68.2C50.3 68.6 64.1 68.6 70 68.5C75.9 68.5 76.7 68.2 79 67.9C81.4 67.6 82.2 67.5 84.1 66.8C86 66 88.6 64.8 90.3 63.6C92 62.4 93.2 61.2 94.5 59.6C95.7 58.1 96.9 56.4 97.7 54.5C98.4 52.6 99 49.3 99.2 48.1Z";

/** `size`, its height (a CSS length): about one line of text beside a status, more where the button would be */
export function Ferry({ size = "1rem" }: { size?: string }) {
  const glow = `ferry-glow${useId().replace(/[^\w-]/g, "")}`;
  return (
    <svg className="ferry" viewBox="-9 -6 118 86" style={{ height: size }} aria-hidden="true" focusable="false" data-testid="ferry">
      <defs>
        <filter id={glow} x="-15%" y="-15%" width="130%" height="130%">
          <feGaussianBlur stdDeviation="3" />
          <feComponentTransfer>
            <feFuncA type="linear" slope="0.9" />
          </feComponentTransfer>
          <feMerge>
            <feMergeNode />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      <g filter={`url(#${glow})`}>
        <g className="ferry-boat">
          <path d={FIGURE} fill="currentColor" />
          <line className="ferry-oar" x1="48" y1="22.4" x2="8.9" y2="67.7" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" data-testid="ferry-oar" />
        </g>
        <g fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
          <path className="ferry-ripple" d="M3 73.5h11" />
          <path className="ferry-ripple" d="M36 75h16" />
          <path className="ferry-ripple" d="M79 72.5h10" />
        </g>
      </g>
    </svg>
  );
}
