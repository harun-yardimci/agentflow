/**
 * Lightweight BM25 / TF-IDF semantic retrieval ranker for code symbols,
 * cross-project playbooks, and shared Blackboard entries.
 * Zero external dependencies; splits camelCase, snake_case, kebab-case, and paths.
 */

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'your', 'when',
  'then', 'than', 'only', 'also', 'have', 'has', 'had', 'not', 'but', 'are',
  'was', 'were', 'will', 'can', 'should', 'must', 'all', 'any', 'use', 'using',
  'used', 'make', 'add', 'fix', 'update', 'create', 'new', 'file', 'files',
]);

export function tokenizeSemantic(text: string): string[] {
  if (!text) return [];
  // Split camelCase boundaries before lowercasing
  const expanded = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  const raw = expanded.match(/[a-z0-9]{2,}/g);
  if (!raw) return [];
  return raw.filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
}

export interface Bm25Document<T> {
  item: T;
  text: string;
  boost?: number;
}

export interface Bm25RankedResult<T> {
  item: T;
  score: number;
  matchedTerms: string[];
}

const MAX_QUERY_TERMS = 80;

export function rankDocumentsBm25<T>(
  queryText: string,
  documents: Bm25Document<T>[],
  options?: { k1?: number; b?: number; limit?: number },
): Bm25RankedResult<T>[] {
  if (documents.length === 0) return [];
  const queryTerms = [...new Set(tokenizeSemantic(queryText))].slice(0, MAX_QUERY_TERMS);
  if (queryTerms.length === 0) return [];

  const k1 = options?.k1 ?? 1.5;
  const b = options?.b ?? 0.75;

  // Single pass: tokenize each document, compute term frequencies (including prefix stems), and accumulate df
  const df = new Map<string, number>();
  const tokenizedDocs = documents.map((doc) => {
    const tokens = tokenizeSemantic(doc.text);
    const tf = new Map<string, number>();
    for (const t of tokens) {
      tf.set(t, (tf.get(t) ?? 0) + 1);
    }

    const termFreqs = new Map<string, number>();
    for (const term of queryTerms) {
      let freq = tf.get(term) ?? 0;
      if (freq === 0 && term.length >= 4) {
        freq = countPrefixMatches(tf, term) * 0.65;
      }
      if (freq > 0) {
        termFreqs.set(term, freq);
        df.set(term, (df.get(term) ?? 0) + 1);
      }
    }

    return { doc, termFreqs, length: tokens.length || 1 };
  });

  const N = tokenizedDocs.length;
  const avgDocLen =
    tokenizedDocs.reduce((sum, d) => sum + d.length, 0) / Math.max(1, N);

  const results: Bm25RankedResult<T>[] = [];

  for (const td of tokenizedDocs) {
    let score = 0;
    const matchedTerms: string[] = [];

    for (const [term, freq] of td.termFreqs.entries()) {
      matchedTerms.push(term);
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const norm = freq * (k1 + 1) / (freq + k1 * (1 - b + b * (td.length / avgDocLen)));
      score += idf * norm;
    }

    if (score > 0) {
      results.push({
        item: td.doc.item,
        score: score * (td.doc.boost ?? 1),
        matchedTerms,
      });
    }
  }

  results.sort((a, bRes) => bRes.score - a.score);
  return options?.limit ? results.slice(0, options.limit) : results;
}

function countPrefixMatches(tf: Map<string, number>, term: string): number {
  let total = 0;
  for (const [key, count] of tf.entries()) {
    if (key.startsWith(term) || (key.length >= 4 && term.startsWith(key))) {
      total += count;
    }
  }
  return total;
}
