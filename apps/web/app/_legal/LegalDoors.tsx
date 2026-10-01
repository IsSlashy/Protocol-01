import Link from "next/link";
import "./legal.css";

/**
 * The foot of a legal document: the other documents, as the landing's ink
 * doors (styx-scene.css, .styx-door), each card one link. The line under each
 * title is the address it opens, in mono, so no door needs copy of its own.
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
            <Link className="styx-card-ink styx-door" href={door.href}>
              <span className="styx-door-title">{door.title}</span>
              <span className="styx-door-line">{door.href}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
