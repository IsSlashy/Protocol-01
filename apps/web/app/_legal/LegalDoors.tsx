import "./legal.css";

/**
 * The foot of a legal document: the other documents, as the landing's ink
 * doors (styx-scene.css, .styx-door), each card one link. The line under each
 * title is the address it opens, in mono, so no door needs copy of its own.
 * Plain anchors, not next/link: a door may open "/" (Home), a page that proves and is cross-origin isolated
 * (lib/isolation/headers.mjs), and only a full navigation arrives there isolated.
 */
export default function LegalDoors({
  doors,
}: {
  doors: { href: string; title: string }[];
}) {
  return (
    <div className="styx-container styx-legal-doors">
      <ul className="styx-doors" style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {doors.map((door) => (
          <li key={door.href} style={{ display: "grid" }}>
            <a className="styx-card-ink styx-door" href={door.href}>
              <span className="styx-door-title">{door.title}</span>
              <span className="styx-door-line">{door.href}</span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
