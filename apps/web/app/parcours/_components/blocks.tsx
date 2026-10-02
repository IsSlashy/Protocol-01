/**
 * Blocs de présentation pour /parcours. Composants serveur : la page
 * n'embarque aucun JavaScript client en dehors de la visionneuse 3D.
 *
 * Dans la langue du voile (30 septembre 2026), celle du front que Spizz a fait
 * pour Styx : papier et encre, étiquettes en monospace, marques carrées, filets
 * d'un pixel, chiffres en grand serif sur un filet. Tout ce qui est visible ici
 * sort du vocabulaire partagé de app/_styx/styx.css et de app/_content : aucune
 * couleur, aucune police et aucune taille de texte n'est écrite dans ce
 * fichier, seulement de la géométrie.
 *
 * Depuis que styx.css sort les titres du thème racine avec `:where()`, les
 * classes styx-h* s'appliquent directement aux vraies balises de titre : les
 * styles en ligne qui remettaient le serif ne servent plus. `serifH1` reste
 * exporté, vide de sens, pour ne casser aucun import.
 *
 * ⚠ Comme dans page.tsx, les {' '} après une balise fermante sont load-bearing :
 * SWC supprime l'espace de tête d'un noeud de texte multiligne.
 */
import type { ReactNode } from 'react';

/** Conservé pour la compatibilité des imports : le serif vient désormais de la classe. */
export const serifH1 = {} as const;

export function Ext({
  href,
  className,
  children,
}: {
  href: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={className}>
      {children}
    </a>
  );
}

/* --- chapitre ---------------------------------------------------------------
 * Une section : dans la colonne de gauche, le numéro et le libellé en
 * monospace (le sourcil de la page d'accueil) au-dessus du titre en serif ;
 * tout le contenu de la section arrive dans la colonne de droite.
 * -------------------------------------------------------------------------- */

export function Section({
  id,
  idx,
  index,
  title,
  dek,
  children,
}: {
  id?: string;
  /** Le numéro de chapitre. */
  idx: string;
  /** Le même libellé que dans l'index de navigation, pour se repérer. */
  index: string;
  title: string;
  dek?: ReactNode;
  /** Conservé pour la compatibilité : toutes les sections sont désormais sur le même papier. */
  alt?: boolean;
  children: ReactNode;
}) {
  return (
    <section id={id} className="styx-section">
      <div className="styx-container styx-section-grid">
        <div className="styx-section-label cx-chapter-head">
          <p className="styx-eyebrow">
            <span>{idx}</span>
            <span>{index}</span>
          </p>
          <h2 className="styx-h2 cx-chapter-title">{title}</h2>
        </div>
        {/* minmax(0, 1fr) : styx-stack-lg est une grille dont la colonne
            implicite est en `auto`, donc elle se dimensionne sur le
            min-content de ses enfants. Mesuré au navigateur : un
            styx-table-wrap contenant un tableau à min-width poussait la
            colonne à 930 px dans une piste de 752 px. */}
        <div className="styx-stack-lg" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
          {dek ? <p className="styx-lede">{dek}</p> : null}
          {children}
        </div>
      </div>
    </section>
  );
}

export function SubHead({ children }: { children: ReactNode }) {
  return (
    <h3
      className="styx-h3"
      style={{
        margin: '0 0 1.1rem',
        paddingTop: '1.15rem',
        borderTop: '1px solid var(--styx-fg)',
      }}
    >
      {children}
    </h3>
  );
}

/* --- ligne de dépôts sous un titre de section ------------------------------- */

export interface RepoRef {
  label: string;
  /** Absent pour un dépôt privé : il n'est pas lié. */
  href?: string;
  /** Vérifié via l'API GitHub le 8 aout 2026. Un dépôt privé est annoncé
   *  comme tel plutot que lié comme s'il était ouvrable. */
  visibility: 'public' | 'privé';
  note?: string;
}

export function RepoLine({ repos }: { repos: readonly RepoRef[] }) {
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '0.7rem 1.75rem',
      }}
    >
      {repos.map((r) => (
        <span
          key={r.label}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '0.6rem',
            minWidth: 0,
          }}
        >
          <span className="styx-mono" style={{ minWidth: 0, wordBreak: 'break-all' }}>
            {r.href && r.visibility === 'public' ? (
              <Ext href={r.href} className="styx-link">
                {r.label}
              </Ext>
            ) : (
              r.label
            )}
          </span>
          <span className="styx-chip">
            {r.visibility === 'public' ? <span className="styx-dot" aria-hidden="true" /> : null}
            {r.visibility}
          </span>
          {r.note ? <span className="styx-note">{r.note}</span> : null}
        </span>
      ))}
    </div>
  );
}

/* --- bandeau de chiffres ---------------------------------------------------
 * Un chiffre en grand serif sur un filet d'encre, son libellé, et d'où il
 * vient, avec sa date.
 * -------------------------------------------------------------------------- */

export interface Stat {
  value: string;
  label: string;
  source?: string;
}

export function StatBand({ stats }: { stats: readonly Stat[] }) {
  return (
    <dl className="cx-facts">
      {stats.map((s) => (
        <div key={s.label} className="cx-fact">
          <dt className="cx-fact-label">{s.label}</dt>
          <dd className="cx-fact-value">{s.value}</dd>
          {s.source ? <dd className="cx-fact-source">{s.source}</dd> : null}
        </div>
      ))}
    </dl>
  );
}

/* --- registre a deux colonnes ---------------------------------------------- */

export interface RegisterRow {
  label: string;
  body: ReactNode;
}

export function Register({
  rows,
  prefix = 'Limite',
}: {
  rows: readonly RegisterRow[];
  prefix?: string;
}) {
  return (
    <div className="styx-grid styx-grid-2">
      {rows.map((r, i) => (
        <div key={r.label} className="styx-card">
          <p className="styx-card-label">
            {prefix} {String(i + 1).padStart(2, '0')}
          </p>
          <h3 className="styx-card-value">{r.label}</h3>
          <p className="styx-card-note">{r.body}</p>
        </div>
      ))}
    </div>
  );
}

/* --- grille de projets ------------------------------------------------------ */

export interface ProjectLink {
  label: string;
  href: string;
}

export interface Project {
  name: string;
  status: string;
  statusKind?: 'ok' | 'warn' | 'neutral';
  body: string;
  stack: string;
  links?: readonly ProjectLink[];
}

export function ProjectGrid({ projects }: { projects: readonly Project[] }) {
  return (
    <div className="styx-grid styx-grid-3">
      {projects.map((p) => (
        <article key={p.name} className="styx-card" style={{ display: 'flex', flexDirection: 'column' }}>
          <span className="styx-chip" style={{ alignSelf: 'flex-start', marginBottom: '1rem' }}>
            {/* Le point cyan est un sceau d'état, pas une décoration : il ne
                marque que ce qui est public et ouvrable. */}
            {p.statusKind === 'ok' ? <span className="styx-dot" aria-hidden="true" /> : null}
            {p.status}
          </span>
          <h3 className="styx-card-value" style={{ fontSize: '1.25rem' }}>
            {p.name}
          </h3>
          <p className="styx-card-note" style={{ flex: 1 }}>
            {p.body}
          </p>
          <p className="styx-mono" style={{ margin: '1rem 0 0' }}>
            {p.stack}
          </p>
          {p.links?.length ? (
            <p className="styx-mono" style={{ margin: '0.6rem 0 0' }}>
              {p.links.map((l) => (
                <span key={l.href} style={{ marginRight: '0.8rem' }}>
                  <Ext href={l.href} className="styx-link">
                    [{l.label}]
                  </Ext>
                </span>
              ))}
            </p>
          ) : null}
        </article>
      ))}
    </div>
  );
}

/* --- etapes ----------------------------------------------------------------- */

export interface Step {
  no: string;
  name: string;
  body: string;
  metaLabel?: string;
  metaHref?: string;
}

export function Steps({ steps }: { steps: readonly Step[] }) {
  return (
    <ul className="styx-steps">
      {steps.map((s) => (
        <li key={s.no} className="styx-step">
          <span className="styx-step-index">{s.no}</span>
          <div>
            <h3 className="styx-h3">{s.name}</h3>
            <p className="styx-step-body">{s.body}</p>
            {s.metaHref && s.metaLabel ? (
              <p className="styx-note" style={{ marginTop: '0.75rem' }}>
                <Ext href={s.metaHref} className="styx-link">
                  {s.metaLabel}
                </Ext>
              </p>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

/* --- liste de points ---------------------------------------------------------
 * Numérotée : le numéro est masqué aux lecteurs d'écran, il ordonne l'oeil, il
 * ne porte pas de sens.
 * -------------------------------------------------------------------------- */

export function Points({ items }: { items: readonly ReactNode[] }) {
  return (
    <ul className="styx-steps">
      {items.map((item, i) => (
        <li key={`point-${i}`} className="styx-step">
          <span className="styx-step-index" aria-hidden="true">
            {String(i + 1).padStart(2, '0')}
          </span>
          <div className="styx-step-body styx-prose">{item}</div>
        </li>
      ))}
    </ul>
  );
}

/* --- réserve ----------------------------------------------------------------
 * Ce qui n'est pas fini, ou pas défendable. L'ambre du système est dépensée une
 * seule fois, sur l'admission du hero ; ici la réserve tient par le cadre et le
 * filet d'encre, pas par la couleur.
 * -------------------------------------------------------------------------- */

export function Reserve({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="styx-card-line" role="note">
      <p className="styx-overline" style={{ marginBottom: '0.9rem' }}>
        {title}
      </p>
      <div className="styx-prose">{children}</div>
    </div>
  );
}

/* --- compétences ------------------------------------------------------------ */

export interface SkillGroup {
  title: string;
  items: string;
  note?: string;
}

export function SkillGrid({ groups }: { groups: readonly SkillGroup[] }) {
  return (
    <div className="styx-grid styx-grid-3">
      {groups.map((g) => (
        <div key={g.title} className="styx-card">
          <h3 className="styx-h3">{g.title}</h3>
          <p className="styx-card-note">{g.items}</p>
          {g.note ? (
            <p className="styx-note" style={{ marginTop: '0.9rem' }}>
              {g.note}
            </p>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/* --- chronologie ------------------------------------------------------------
 * Un tableau plutôt qu'une liste d'étapes : la colonne de dates de styx-step
 * fait 3,5rem, ce qui coupe « 2023 à 2024 ».
 * -------------------------------------------------------------------------- */

export interface TimelineRow {
  when: string;
  role: string;
  org: string;
  body: string;
}

export function Timeline({ rows }: { rows: readonly TimelineRow[] }) {
  return (
    <div className="styx-table-wrap">
      <table className="styx-table" style={{ minWidth: '44rem' }}>
        <caption className="styx-sr-only">
          Parcours professionnel et diplômes, du plus récent au plus ancien
        </caption>
        <thead>
          <tr>
            <th scope="col">Période</th>
            <th scope="col">Poste et organisation</th>
            <th scope="col">Détail</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.when}-${r.role}`}>
              <td style={{ whiteSpace: 'nowrap' }}>
                <span className="styx-mono styx-code-name">{r.when}</span>
              </td>
              <td style={{ minWidth: '16ch' }}>
                <p className="styx-h3" style={{ fontSize: '1.1rem', margin: '0 0 0.3rem' }}>
                  {r.role}
                </p>
                <p className="styx-mono" style={{ margin: 0 }}>
                  {r.org}
                </p>
              </td>
              <td>{r.body}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* --- tableau générique ------------------------------------------------------ */

export type Cell = ReactNode;

export function DataTable({
  caption,
  head,
  rows,
  /** Largeur minimale avant que le cadre ne défile horizontalement. */
  minWidth = '42rem',
  note,
}: {
  caption: string;
  head: readonly string[];
  rows: readonly (readonly Cell[])[];
  minWidth?: string;
  note?: ReactNode;
}) {
  return (
    <div>
      <div className="styx-table-wrap">
        <table className="styx-table" style={{ minWidth }}>
          <caption className="styx-sr-only">{caption}</caption>
          <thead>
            <tr>
              {head.map((h) => (
                <th key={h} scope="col">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`row-${i}`}>
                {r.map((c, j) => (
                  <td key={`cell-${i}-${j}`}>
                    {j === 0 ? <span className="styx-mono styx-code-name">{c}</span> : c}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {note ? (
        <p className="styx-note" style={{ marginTop: '1rem' }}>
          {note}
        </p>
      ) : null}
    </div>
  );
}
