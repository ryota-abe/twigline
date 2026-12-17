// Fuzzy matching of file paths, like Ctrl+P in VS Code.
// The characters typed have to appear in the path in order (lgfm matches LoginForm.tsx); words separated by spaces must all match
// (hooks auth matches src/hooks/useAuth.ts). Matches at the start of a name or word, and runs of consecutive characters, rank higher.
// Scoring follows fzy (https://github.com/jhawthorn/fzy), with a small preference for matches in the file name over the folders.

const GAP_LEADING = -0.005;
const GAP_TRAILING = -0.005;
const GAP_INNER = -0.01;
const MATCH_CONSECUTIVE = 1.0;
const BONUS_SLASH = 0.9;
const BONUS_WORD = 0.8;
const BONUS_CAPITAL = 0.7;
const BONUS_DOT = 0.6;
/** Per matched character in the file name (after the last /) */
const BONUS_BASENAME = 0.05;
/** Longer paths are not scored (they only match or not); the table would grow with length × query */
const MAX_SCORED = 1024;

export interface FuzzyMatch {
  score: number;
  /** Indexes of the matched characters in the path, ascending */
  positions: number[];
}

/** The words of a query (split at spaces, lower-cased). An empty list matches everything */
export function queryTerms(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((x) => x.length > 0);
}

function isSubsequence(term: string, hay: string): boolean {
  let i = 0;
  for (let j = 0; j < hay.length && i < term.length; j++) if (hay[j] === term[i]) i++;
  return i === term.length;
}

function bonuses(path: string): Float64Array {
  const out = new Float64Array(path.length);
  const base = path.lastIndexOf('/') + 1;
  for (let j = 0; j < path.length; j++) {
    const prev = j === 0 ? '/' : path[j - 1];
    const cur = path[j];
    let b = 0;
    if (prev === '/') b = BONUS_SLASH;
    else if (prev === '-' || prev === '_' || prev === ' ') b = BONUS_WORD;
    else if (prev === '.') b = BONUS_DOT;
    else if (prev >= 'a' && prev <= 'z' && cur >= 'A' && cur <= 'Z') b = BONUS_CAPITAL;
    if (j >= base) b += BONUS_BASENAME;
    out[j] = b;
  }
  return out;
}

function scoreTerm(term: string, path: string, lower: string, bonus: Float64Array): FuzzyMatch {
  const n = term.length;
  const m = path.length;
  if (m > MAX_SCORED) {
    // Only where the characters are, without scoring
    const positions: number[] = [];
    let i = 0;
    for (let j = 0; j < m && i < n; j++) if (lower[j] === term[i]) (positions.push(j), i++);
    return { score: 0, positions };
  }
  const D: Float64Array[] = [];
  const M: Float64Array[] = [];
  for (let i = 0; i < n; i++) {
    const d = new Float64Array(m);
    const mm = new Float64Array(m);
    let prev = -Infinity;
    const gap = i === n - 1 ? GAP_TRAILING : GAP_INNER;
    for (let j = 0; j < m; j++) {
      if (lower[j] === term[i]) {
        let s = -Infinity;
        if (i === 0) s = j * GAP_LEADING + bonus[j];
        else if (j > 0) s = Math.max(M[i - 1][j - 1] + bonus[j], D[i - 1][j - 1] + MATCH_CONSECUTIVE);
        d[j] = s;
        prev = Math.max(s, prev + gap);
        mm[j] = prev;
      } else {
        d[j] = -Infinity;
        prev = prev + gap;
        mm[j] = prev;
      }
    }
    D.push(d);
    M.push(mm);
  }
  const positions = new Array<number>(n);
  let required = false;
  let j = m - 1;
  for (let i = n - 1; i >= 0; i--) {
    for (; j >= 0; j--) {
      if (D[i][j] !== -Infinity && (required || D[i][j] === M[i][j])) {
        required = i > 0 && j > 0 && M[i][j] === D[i - 1][j - 1] + MATCH_CONSECUTIVE;
        positions[i] = j--;
        break;
      }
    }
  }
  return { score: M[n - 1][m - 1], positions };
}

/** How well a path matches the query words (from queryTerms). null when it does not match */
export function fuzzyMatch(terms: string[], path: string): FuzzyMatch | null {
  if (terms.length === 0) return { score: 0, positions: [] };
  const lower = path.toLowerCase();
  for (const term of terms) if (!isSubsequence(term, lower)) return null;
  const bonus = bonuses(path);
  let score = 0;
  const positions = new Set<number>();
  for (const term of terms) {
    const r = scoreTerm(term, path, lower, bonus);
    score += r.score;
    for (const p of r.positions) positions.add(p);
  }
  return { score, positions: [...positions].sort((a, b) => a - b) };
}

/**
 * Filter items by the query and sort the matches best first (ties: shorter path, then by name).
 * With an empty query, all items in their own order
 */
export function fuzzyFilter<T>(items: readonly T[], query: string, pathOf: (item: T) => string): { item: T; match: FuzzyMatch }[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return items.map((item) => ({ item, match: { score: 0, positions: [] } }));
  const out: { item: T; match: FuzzyMatch; path: string }[] = [];
  for (const item of items) {
    const path = pathOf(item);
    const match = fuzzyMatch(terms, path);
    if (match) out.push({ item, match, path });
  }
  out.sort((a, b) => b.match.score - a.match.score || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out.map(({ item, match }) => ({ item, match }));
}
