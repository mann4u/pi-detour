import { DEFAULTS, score, type Doc } from "./ranking.ts";

export const DOCS: Doc[] = [
  { id: "1", terms: ["bm25", "ranking", "search"] },
  { id: "2", terms: ["bm25", "ranking"] },
  { id: "3", terms: ["search", "index"] },
];

export function search(query: string): string[] {
  const averageLength = DOCS.reduce((sum, doc) => sum + doc.terms.length, 0) / DOCS.length;
  return [...DOCS]
    .map((doc) => ({ id: doc.id, score: score(query.split(/\s+/), doc, averageLength) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.id)
    .slice(0, 3);
}

export { DEFAULTS };
