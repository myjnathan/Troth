/**
 * Memory search index: node:sqlite + FTS5, one hard-isolated pair of tables per ownership.
 *
 * Source: written for Troth. No third-party code adapted. Contracts verified against the running
 * platform: `node:sqlite` needs no flag on Node 22, FTS5 and external-content tables work, and
 * the platform's own session search uses `unicode61` with no CJK handling (which is why
 * tokenize.js exists).
 *
 * Why two physical partitions instead of one table with an `ownership` column: personal memory
 * being invisible to the organization is the precondition of the product, not a filter someone
 * can forget. With separate tables an organizational query cannot return a personal row even if
 * a predicate were wrong — there is nothing to leak from. Ownership is also immutable, so a row
 * never moves between partitions.
 *
 * Why the FTS5 table is an EXTERNAL CONTENT table: the inverted index would otherwise keep its
 * own copy of the text in a `<name>_content` shadow table, and the memory body already lives in
 * the storage domain. The content table here holds only the token projection plus the columns
 * the ACL filters on, so the raw text is never duplicated in SQLite.
 *
 * Why `CROSS JOIN`: SQLite may otherwise drive a query from the content table's owner index and
 * probe FTS once per row — measured at 200k rows, that plan is orders of magnitude slower. The
 * keyword fixes the join order so the index drives the query and the ACL is applied to each
 * candidate row inside the same statement.
 */

import { tokenizeForIndex } from './tokenize.js';
import { CLASSIFICATIONS, classificationsUpTo } from './policy.js';

/** Physical partitions. The names are also the SQL table prefixes. */
export const PARTITIONS = Object.freeze({
  personal: { content: 'personal_memories', fts: 'personal_fts' },
  organizational: { content: 'org_memories', fts: 'org_fts' },
});

/** Ranking is computed over the most recent matching rows, not over every match. See below. */
export const DEFAULT_RANK_WINDOW = 500;

/**
 * Thrown when a statement would search without a complete visibility scope.
 *
 * This is the guard behind the first iron law: there is no code path that emits `MATCH` without
 * the owner and classification predicates, because the builder refuses to build one.
 */
export class MissingVisibilityScopeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MissingVisibilityScopeError';
  }
}

/** Thrown when the index cannot be opened at all (no `node:sqlite`, unwritable path). */
export class IndexUnavailableError extends Error {
  constructor(message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = 'IndexUnavailableError';
  }
}

/** Table DDL, generated so both partitions stay identical by construction. */
function ddl({ content, fts }) {
  return `
    CREATE TABLE IF NOT EXISTS ${content} (
      id INTEGER PRIMARY KEY,
      memory_id TEXT NOT NULL UNIQUE,
      owner TEXT NOT NULL,
      agent TEXT,
      scope TEXT,
      type TEXT,
      classification TEXT NOT NULL,
      source_ref TEXT,
      valid_from INTEGER NOT NULL,
      valid_to INTEGER,
      created_by TEXT,
      approved_by TEXT,
      superseded_by TEXT,
      tokens TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ${content}_owner_active ON ${content} (owner, valid_to);
    CREATE VIRTUAL TABLE IF NOT EXISTS ${fts} USING fts5(
      tokens,
      content='${content}',
      content_rowid='id',
      tokenize='unicode61'
    );
  `;
}

/**
 * The visibility predicate for one partition.
 *
 * Everything a statement may filter on is assembled here, and the function throws rather than
 * returning a partial predicate. That is the whole enforcement mechanism: a caller cannot ask
 * for "search everything" by passing an incomplete scope.
 *
 * @param {'personal' | 'organizational'} partition
 * @param {{ owner?: unknown, clearance?: unknown }} acl
 * @returns {{ sql: string, params: unknown[] }}
 */
export function aclPredicate(partition, acl) {
  if (acl === null || typeof acl !== 'object') {
    throw new MissingVisibilityScopeError('a visibility scope is required before searching memory');
  }
  if (typeof acl.owner !== 'string' || acl.owner === '') {
    throw new MissingVisibilityScopeError('visibility scope is incomplete: owner is required');
  }
  const params = [acl.owner];
  let sql = 'c.owner = ?';
  if (partition === 'organizational') {
    // Personal rows are the owner's own and carry a classification only as a label, so no
    // clearance applies to them. Organizational rows are gated by it — this is the "密级" half of
    // the first iron law.
    if (!CLASSIFICATIONS.includes(acl.clearance)) {
      throw new MissingVisibilityScopeError(
        `visibility scope is incomplete: clearance must be one of ${CLASSIFICATIONS.join(', ')}`,
      );
    }
    const allowed = classificationsUpTo(acl.clearance);
    sql += ` AND c.classification IN (${allowed.map(() => '?').join(', ')})`;
    params.push(...allowed);
  } else if (partition !== 'personal') {
    throw new MissingVisibilityScopeError(`unknown partition '${partition}'`);
  }
  return { sql, params };
}

/** Optional namespace filters. Never a security boundary — see the note in memory.js. */
function namespacePredicates({ scope, type }) {
  const parts = [];
  const params = [];
  if (typeof scope === 'string' && scope !== '') {
    parts.push('c.scope = ?');
    params.push(scope);
  }
  if (typeof type === 'string' && type !== '') {
    parts.push('c.type = ?');
    params.push(type);
  }
  return { sql: parts.length > 0 ? ` AND ${parts.join(' AND ')}` : '', params };
}

function validityPredicate(includeInvalid) {
  return includeInvalid ? '' : ' AND c.valid_to IS NULL';
}

/**
 * Build the ranked search statement for one partition.
 *
 * `MATCH` and the ACL live in ONE statement, so a row that fails the ACL can never be returned
 * to the caller — filtering happens in the database, before any row crosses into the process.
 *
 * Ranking is deliberately bounded: `rank` (bm25) over every match of a common term measured
 * 9–14 ms at 200k rows, because SQLite must score and sort all of them. Ordering the inner
 * query by rowid — which is insertion order, so newest first — lets FTS5 stop after the window
 * fills, and bm25 then ranks only those rows: 0.5–0.7 ms for the same queries. The cost is that
 * a very old match can fall outside the window; for memory, recency is the better tie-break
 * anyway. Callers that need exhaustive results raise `rankWindow`.
 *
 * @returns {{ sql: string, params: unknown[] }}
 */
export function buildSearchSql(partition, { acl, match, scan = [], includeInvalid = false, scope, type, rankWindow, limit } = {}) {
  const tables = PARTITIONS[partition];
  if (tables === undefined) throw new MissingVisibilityScopeError(`unknown partition '${partition}'`);
  const visibility = aclPredicate(partition, acl);
  const namespace = namespacePredicates({ scope, type });
  const validity = validityPredicate(includeInvalid);
  const where = `${visibility.sql}${namespace.sql}${validity}`;
  const limitValue = Number.isInteger(limit) && limit > 0 ? limit : 20;
  const windowValue = Number.isInteger(rankWindow) && rankWindow > 0 ? rankWindow : DEFAULT_RANK_WINDOW;
  const params = [...visibility.params, ...namespace.params];

  // A single CJK character has no bigram to match on, so it becomes a LIKE over the token
  // column. It is the same statement and the same ACL — only the scan is slower.
  let scanSql = '';
  const scanParams = [];
  for (const char of scan) {
    scanSql += " AND c.tokens LIKE ? ESCAPE '\\'";
    scanParams.push(`%${char.replace(/[\\%_]/g, special => `\\${special}`)}%`);
  }

  if (match === null || match === undefined) {
    if (scanParams.length === 0) {
      throw new TypeError('buildSearchSql needs a match expression or a scan character');
    }
    return {
      sql: `SELECT c.memory_id AS id, 0 AS score FROM ${tables.content} AS c
        WHERE ${where}${scanSql}
        ORDER BY c.valid_from DESC, c.id DESC LIMIT ?`,
      params: [...params, ...scanParams, limitValue],
    };
  }

  return {
    sql: `SELECT id, score FROM (
        SELECT c.memory_id AS id, rank AS score
        FROM ${tables.fts} CROSS JOIN ${tables.content} AS c ON c.id = ${tables.fts}.rowid
        WHERE ${where}${scanSql} AND ${tables.fts} MATCH ?
        ORDER BY ${tables.fts}.rowid DESC LIMIT ?
      ) ORDER BY score LIMIT ?`,
    params: [...params, ...scanParams, match, windowValue, limitValue],
  };
}

/**
 * Build the browse statement (no query) for one partition.
 *
 * @returns {{ sql: string, params: unknown[] }}
 */
export function buildListSql(partition, { acl, includeInvalid = false, scope, type, limit } = {}) {
  const tables = PARTITIONS[partition];
  if (tables === undefined) throw new MissingVisibilityScopeError(`unknown partition '${partition}'`);
  const visibility = aclPredicate(partition, acl);
  const namespace = namespacePredicates({ scope, type });
  const limitValue = Number.isInteger(limit) && limit > 0 ? limit : 50;
  return {
    // `c.id` is the rowid, so it breaks ties by insertion order: two writes inside the same
    // millisecond still list newest first.
    sql: `SELECT c.memory_id AS id, 0 AS score FROM ${tables.content} AS c
      WHERE ${visibility.sql}${namespace.sql}${validityPredicate(includeInvalid)}
      ORDER BY c.valid_from DESC, c.id DESC LIMIT ?`,
    params: [...visibility.params, ...namespace.params, limitValue],
  };
}

/**
 * Open the index.
 *
 * The database is derived data: it is rebuilt from the storage domain on every start, so a
 * missing or corrupt file is never a data-loss event. A configured file path that cannot be
 * opened therefore falls back to an in-memory index with a warning rather than failing the
 * subsystem — search stays available, which is the point of an index.
 *
 * @param {{ path?: string, log?: { warn: Function, error: Function } }} options
 */
export async function createSearchIndex({ path = ':memory:', log = {} } = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  let db;
  try {
    db = new DatabaseSync(path);
    if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  } catch (error) {
    log.warn?.(`memory index: cannot open '${path}' (${error?.message ?? error}); falling back to an in-memory index`);
    db = new DatabaseSync(':memory:');
  }

  const statements = new Map();
  const prepare = sql => {
    let statement = statements.get(sql);
    if (statement === undefined) {
      statement = db.prepare(sql);
      statements.set(sql, statement);
    }
    return statement;
  };

  const create = () => {
    for (const partition of Object.values(PARTITIONS)) db.exec(ddl(partition));
  };
  const drop = () => {
    for (const { content, fts } of Object.values(PARTITIONS)) {
      db.exec(`DROP TABLE IF EXISTS ${fts}`);
      db.exec(`DROP TABLE IF EXISTS ${content}`);
    }
    statements.clear();
  };

  const insertSql = partition => `
    INSERT INTO ${partition.content}
      (memory_id, owner, agent, scope, type, classification, source_ref, valid_from, valid_to,
       created_by, approved_by, superseded_by, tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  const ftsInsertSql = partition => `INSERT INTO ${partition.fts} (rowid, tokens) VALUES (?, ?)`;
  const findSql = partition => `SELECT id FROM ${partition.content} WHERE memory_id = ?`;
  const validitySql = partition => `
    UPDATE ${partition.content} SET valid_to = ?, superseded_by = ? WHERE memory_id = ?`;

  const upsert = record => {
    const partition = PARTITIONS[record.ownership];
    if (partition === undefined) throw new MissingVisibilityScopeError(`unknown ownership '${record.ownership}'`);
    const existing = prepare(findSql(partition)).get(record.id);
    // Records are append-only: content never changes, so a row that already exists can only be
    // acquiring its invalidation marker. Re-indexing it would duplicate every posting.
    if (existing !== undefined) {
      prepare(validitySql(partition)).run(record.valid_to ?? null, record.superseded_by ?? null, record.id);
      return;
    }
    const tokens = tokenizeForIndex(record.content);
    const info = prepare(insertSql(partition)).run(
      record.id,
      record.owner,
      record.agent ?? null,
      record.scope ?? null,
      record.type ?? null,
      record.classification,
      record.source_ref ?? null,
      record.valid_from,
      record.valid_to ?? null,
      record.created_by ?? null,
      record.approved_by ?? null,
      record.superseded_by ?? null,
      tokens,
    );
    prepare(ftsInsertSql(partition)).run(Number(info.lastInsertRowid), tokens);
  };

  const bulk = records => {
    db.exec('BEGIN');
    try {
      for (const record of records) upsert(record);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  create();

  return {
    kind: 'sqlite-fts5',
    path,

    upsert,

    /**
     * Replace the whole index. Dropping and recreating avoids FTS5's external-content delete
     * protocol, which needs the old token text for every row.
     */
    rebuild(records) {
      drop();
      create();
      bulk(records);
    },

    /** Ranked search inside one partition. Returns `{ id, score }`; score is bm25, lower is better. */
    search(partition, options) {
      const { sql, params } = buildSearchSql(partition, options);
      return prepare(sql).all(...params);
    },

    /** Newest-first browse inside one partition. */
    list(partition, options) {
      const { sql, params } = buildListSql(partition, options);
      return prepare(sql).all(...params);
    },

    /** Exposed so tests can assert on the statement actually executed. */
    explain(partition, options) {
      const { sql, params } = buildSearchSql(partition, options);
      return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
    },

    count(partition) {
      const table = PARTITIONS[partition]?.content;
      if (table === undefined) throw new MissingVisibilityScopeError(`unknown partition '${partition}'`);
      return prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    },

    close() {
      statements.clear();
      db.close();
    },
  };
}

/**
 * A stand-in used when no index can be opened.
 *
 * It refuses to answer rather than answering wrongly: an empty result set from a broken index
 * reads as "you have no memories", which is a lie the caller cannot detect.
 */
export function unavailableIndex(reason) {
  const fail = () => {
    throw new IndexUnavailableError(reason);
  };
  return {
    kind: 'unavailable',
    path: null,
    upsert: () => {},
    rebuild: () => {},
    search: fail,
    list: fail,
    explain: fail,
    count: () => 0,
    close: () => {},
  };
}
