/**
 * CJK-aware tokenization for the memory search index.
 *
 * Source: written for Troth. No third-party code adapted.
 *
 * Why this file exists: SQLite's FTS5 tokenizers cannot segment Chinese. `unicode61` emits a
 * whole CJK run as ONE token, so a word query matches nothing; `trigram` needs three characters,
 * so a two-character name is unfindable. Both were measured on Node 22 (see the probe notes in
 * docs/ARCHITECTURE.md §2) before this file was written. Pre-tokenizing into overlapping
 * two-character windows at write time — and slicing queries the same way — turns word search
 * into phrase search over bigrams, which FTS5 does well.
 *
 * The write side and the query side MUST stay symmetric: a query phrase is only findable when
 * the document was indexed with the same window. Both live here so they cannot drift apart.
 */

/**
 * Code point ranges treated as "needs bigram segmentation". Kana and Hangul are included
 * because they have the same no-whitespace problem as Chinese; Latin, digits and punctuation
 * are left to FTS5's own tokenizer.
 */
const CJK_RANGES = [
  [0x4e00, 0x9fff], // CJK Unified Ideographs — checked first: it is by far the common case
  [0x3400, 0x4dbf], // CJK Extension A
  [0x3040, 0x30ff], // Hiragana + Katakana
  [0xac00, 0xd7af], // Hangul syllables
  [0x1100, 0x11ff], // Hangul Jamo
  [0x3130, 0x318f], // Hangul compatibility Jamo
  [0x3100, 0x312f], // Bopomofo
  [0x31f0, 0x31ff], // Katakana phonetic extensions
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xff66, 0xff9f], // Halfwidth Katakana
  [0x20000, 0x2a6df], // CJK Extension B
  [0x2a700, 0x2ebef], // CJK Extensions C–F
  [0x30000, 0x323af], // CJK Extensions G–H
];

/** Below this every code point is Latin, digit, punctuation or control — never CJK. */
const FIRST_CJK = 0x1100;

/** Queries longer than this are truncated: a huge MATCH expression is a denial-of-service, not a search. */
export const MAX_QUERY_CHARS = 512;

/** True when one code point must be segmented rather than handed to FTS5 as-is. */
export function isCjkCodePoint(codePoint) {
  if (codePoint < FIRST_CJK) return false;
  for (const [low, high] of CJK_RANGES) {
    if (codePoint >= low && codePoint <= high) return true;
  }
  return false;
}

/**
 * Turn one text into the token stream that is stored in the index's content column.
 *
 * Bigrams (not unigrams) keep the index at the size quoted in the architecture notes and make
 * phrase queries precise: a bigram sequence reproduces the original substring exactly, so
 * `"支付 付网 网关"` matches "支付网关" and nothing else. A lone CJK character cannot form a
 * window, so it is emitted as itself — that costs nothing and keeps isolated characters findable.
 *
 * Latin runs are passed through untouched: FTS5's unicode61 already segments them into words,
 * and rewriting them here would only create a second tokenizer to keep in sync.
 *
 * @param {string} text - Raw memory content.
 * @returns {string} Space-joined token stream.
 */
export function tokenizeForIndex(text) {
  const tokens = [];
  let cjk = '';
  let other = '';

  const flushCjk = () => {
    if (cjk === '') return;
    if (cjk.length === 1) {
      tokens.push(cjk);
    } else {
      for (let i = 0; i + 1 < cjk.length; i += 1) tokens.push(cjk.slice(i, i + 2));
    }
    cjk = '';
  };
  const flushOther = () => {
    // Whitespace-only runs carry no token, and trimming keeps the stored projection readable
    // without changing token positions — FTS5 assigns positions over the whole column text.
    if (other.trim() !== '') tokens.push(other.trim());
    other = '';
  };

  for (const char of String(text)) {
    if (isCjkCodePoint(char.codePointAt(0))) {
      flushOther();
      cjk += char;
    } else {
      flushCjk();
      other += char;
    }
  }
  flushCjk();
  flushOther();
  return tokens.join(' ');
}

/** One FTS5 phrase: tokens in double quotes, adjacent tokens separated by one space. */
function phrase(tokens) {
  return `"${tokens.join(' ').replace(/"/g, '""')}"`;
}

/**
 * Slice a query the same way {@link tokenizeForIndex} slices content.
 *
 * Every CJK run of two or more characters becomes ONE phrase of its bigrams, so a match means
 * "this exact substring". Separate runs and separate Latin words are combined with FTS5's
 * implicit AND — word order across segments must not decide whether a memory is recalled.
 *
 * A single CJK character cannot be expressed as a bigram phrase. It is returned in `scan`
 * instead, and the index answers it with a `LIKE` over the token column. That is a full scan of
 * the caller's visible rows — correct, but slow at scale — so callers can report it honestly
 * rather than pretending single-character search is as cheap as word search.
 *
 * All user text is wrapped in double quotes with internal quotes doubled, so no FTS5 operator
 * (`OR`, `NEAR`, `*`, `-`, `^`) can be smuggled in through a query string.
 *
 * @param {string} query - Raw user query.
 * @returns {{ match: string | null, scan: string[] }} FTS5 MATCH expression (null when the
 * query has no searchable token) and single characters needing a scan.
 */
export function buildQuery(query) {
  const text = String(query ?? '').slice(0, MAX_QUERY_CHARS);
  const phrases = [];
  const scan = [];
  let cjk = '';
  let other = '';

  const flushCjk = () => {
    if (cjk === '') return;
    if (cjk.length === 1) {
      scan.push(cjk);
    } else {
      const bigrams = [];
      for (let i = 0; i + 1 < cjk.length; i += 1) bigrams.push(cjk.slice(i, i + 2));
      phrases.push(phrase(bigrams));
    }
    cjk = '';
  };
  const flushOther = () => {
    if (other === '') return;
    // Latin words are quoted whole; FTS5 tokenizes inside the quotes, so "rate-limit" stays a
    // phrase of two adjacent tokens and punctuation never reaches the query grammar. Words with
    // no letter or digit produce no token at all, so they are dropped rather than matched.
    for (const word of other.split(/\s+/)) {
      if (/[\p{L}\p{N}]/u.test(word)) phrases.push(phrase([word]));
    }
    other = '';
  };

  for (const char of text) {
    if (isCjkCodePoint(char.codePointAt(0))) {
      flushOther();
      cjk += char;
    } else {
      flushCjk();
      other += char;
    }
  }
  flushCjk();
  flushOther();

  return { match: phrases.length > 0 ? phrases.join(' ') : null, scan };
}
