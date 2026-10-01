/**
 * Docs search: every chapter's words, found at the start of a word.
 *
 * Carried over from the search Spizz built for his docs (styx-fe,
 * src/docs/search.ts) and fitted to ours: a chapter here is a topic id, its
 * text is what the page renders for it (title, lede, features, code), read
 * through the dictionary so a French reader searches French.
 *
 *  - every word of the query must appear somewhere in the chapter, each at the
 *    start of a word ("ip" finds "IP address", not "shipped");
 *  - chapters whose title holds every word come first, then the rest in the
 *    rail's order;
 *  - each result carries a snippet around the first word, cut on word
 *    boundaries.
 *
 * An empty query returns every chapter, in the rail's order, with no snippet:
 * the palette then works as a plain jump list, as it always has.
 */
export interface SearchChapter {
  id: string;
  title: string;
  group: string;
  /** Everything the chapter shows after its title, in reading order. */
  passages: string[];
}

export interface SearchResult {
  chapter: SearchChapter;
  snippet: string;
}

const SNIPPET_LEAD = 50;
const SNIPPET_LENGTH = 150;

/** The words of a query, lower-cased, in the order typed. */
export function searchTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Where any of the words appear at the start of a word, each match captured,
 * so splitting a text on it leaves the matches at the odd indices.
 */
export function termPattern(terms: string[], flags = "giu"): RegExp {
  const escaped = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?<![\\p{L}\\p{N}])(${escaped.join("|")})`, flags);
}

function excerpt(text: string, at: number): string {
  let start = Math.max(0, at - SNIPPET_LEAD);
  if (start > 0) start = text.lastIndexOf(" ", start) + 1;
  let end = Math.min(text.length, start + SNIPPET_LENGTH);
  const space = text.lastIndexOf(" ", end);
  if (end < text.length && space > at) end = space;
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

export function searchDocs(query: string, chapters: SearchChapter[]): SearchResult[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return chapters.map((chapter) => ({ chapter, snippet: "" }));
  const patterns = terms.map((term) => termPattern([term], "iu"));
  const named: SearchResult[] = [];
  const mentioned: SearchResult[] = [];
  for (const chapter of chapters) {
    // Code keeps its line breaks on the page; here all whitespace is one space,
    // so a snippet reads as one line.
    const passages = chapter.passages.map((text) => text.replace(/\s+/g, " ")).filter(Boolean);
    const whole = [chapter.title, chapter.group, ...passages].join(" ");
    if (!patterns.every((pattern) => pattern.test(whole))) continue;
    const hit = passages.find((text) => patterns[0].test(text));
    const snippet = hit ? excerpt(hit, hit.search(patterns[0])) : excerpt(passages[0] ?? "", 0);
    (patterns.every((pattern) => pattern.test(chapter.title)) ? named : mentioned).push({ chapter, snippet });
  }
  return [...named, ...mentioned];
}
