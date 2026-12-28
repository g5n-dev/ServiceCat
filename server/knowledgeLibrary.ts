import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, readFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Article, KnowledgeScope, DocumentEntry } from '../knowledge.ts'
import { check } from './check.ts'
import { makeIndex, type Publication } from './knowledgeIndex.ts'
import { reviewRevision, type SourceDocument } from './knowledgeRevision.ts'

export const digest = (token: string) => createHash('sha256').update(token).digest()
function fingerprint(row: Record<string, unknown>) {
  // Preserve legacy locks until the first edit. New writes rotate even if
  // the clock has not ticked or a public document ID is reused.
  const values = [row.id, row.draft, row.updatedAt, row.live, row.publishedAt]
  if (row.editRevision != null) values.push(row.editRevision)
  if (row.verifiedAt != null) values.push(row.verifiedAt)
  return digest(JSON.stringify(values)).toString('hex')
}
// Legacy rows have a publication timestamp but no independent age anchor.
// Never use updatedAt: it also changes for unpublished drafts.
function originalAge(row: Record<string, unknown>, live: Article) {
  const publishedAt = Number(row.publishedAt ?? 0)
  return Math.min(publishedAt, Number(row.freshnessAt ?? publishedAt), live.sourceUpdatedAt ?? publishedAt)
}
function publication(row: Record<string, unknown>, live: Article): Publication {
  const verifiedAt = row.verifiedAt == null ? undefined : Number(row.verifiedAt)
  return {
    publishedAt: Number(row.publishedAt ?? 0),
    liveRevision: row.liveRevision ? String(row.liveRevision) : undefined,
    verifiedAt,
    freshnessAt: Math.max(originalAge(row, live), verifiedAt ?? 0),
  }
}
const bodyHash = (doc: Article) => digest(doc.content.replace(/\r\n?/g, '\n').trim()).toString('hex')
// PUT places the ID first, whereas imports historically placed it last.
// Keep the actual published JSON when only property order differs: the
// publication lock and modified flag compare the stored snapshots verbatim.
function snapshot({
  id,
  title,
  category,
  content,
  keywords,
  sourceUpdatedAt,
  reviewAfterDays,
  pauseWhenDue,
}: Article) {
  return JSON.stringify({
    id,
    title,
    category,
    content,
    keywords,
    sourceUpdatedAt,
    reviewAfterDays,
    pauseWhenDue: pauseWhenDue || undefined,
  })
}
// Load a private model only at library startup, from the same isolated
// directory as its database. Invalid or oversize files fail back to lexical.
function vectors(path: string) {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null
  }
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return null
  }
}
export function library(dir: string, scope: KnowledgeScope) {
  const path = join(dir, scope + '-knowledge.sqlite')
  const db = new DatabaseSync(path)
  chmodSync(path, 0o600)
  db.exec(
    'CREATE TABLE IF NOT EXISTS articles(id TEXT PRIMARY KEY,draft TEXT,updatedAt INTEGER,live TEXT,publishedAt INTEGER); CREATE TABLE IF NOT EXISTS integration(id INTEGER PRIMARY KEY CHECK(id=1),hash BLOB)',
  )
  // External document IDs can be reused after deletion. A permanent key for
  // each incarnation prevents a new article from inheriting old links.
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(articles)')
      .all()
      .map((c) => c.name),
  )
  for (const name of ['entityId', 'evidenceRevision', 'liveRevision', 'editRevision']) {
    if (!columns.has(name))
      db.exec(
        `ALTER TABLE articles ADD COLUMN ${name} TEXT CHECK(length(${name})=32 AND ${name} NOT GLOB '*[^0-9a-f]*')`,
      )
  }
  if (!columns.has('freshnessAt')) db.exec('ALTER TABLE articles ADD COLUMN freshnessAt INTEGER')
  if (!columns.has('verifiedAt')) db.exec('ALTER TABLE articles ADD COLUMN verifiedAt INTEGER')
  if (!columns.has('liveSeq')) db.exec('ALTER TABLE articles ADD COLUMN liveSeq INTEGER')
  if (!columns.has('publishedHash'))
    db.exec('ALTER TABLE articles ADD COLUMN publishedHash TEXT CHECK(length(publishedHash)=64)')
  db.exec(`UPDATE articles SET entityId=lower(hex(randomblob(16))) WHERE entityId IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS article_entity ON articles(entityId)`)
  const removed = new Set<(id: string) => void>()
  const view = scope === 'platform' ? 'live' : 'draft'
  const sort = scope === 'platform' ? 'publishedAt' : 'updatedAt'
  db.exec(`CREATE INDEX IF NOT EXISTS article_catalog ON articles(${sort} DESC,id) WHERE ${view} IS NOT NULL`)
  // Keep the legacy (NULL) token up to the first visible edit. Never rotate
  // the document identity: historical tasks and graph edges refer to it.
  // Compare parsed fields, so an import with reordered keys is a no-op.
  // A fresh token on revert prevents an old confirmation coming back to life.
  const changed = (column: 'draft' | 'live') =>
    ['title', 'content', 'category', 'keywords']
      .map(
        (field) => `json_extract(OLD.${column},'$.${field}') IS NOT json_extract(NEW.${column},'$.${field}')`,
      )
      .join(' OR ')
  db.exec(`CREATE TRIGGER IF NOT EXISTS article_evidence_revision
    AFTER UPDATE OF ${view} ON articles
    WHEN OLD.${view} IS NOT NULL AND NEW.${view} IS NOT NULL AND OLD.${view} IS NOT NEW.${view}
      AND (${changed(view)})
    BEGIN
      UPDATE articles SET evidenceRevision=lower(hex(randomblob(16))) WHERE id=NEW.id;
    END`)
  // Bind new lookups to the published version, never the editable draft or
  // a review timestamp. Initialize old live rows only, not historical jobs.
  db.exec(`CREATE TRIGGER IF NOT EXISTS article_live_revision
    AFTER UPDATE OF live ON articles
    WHEN OLD.live IS NOT NEW.live
      AND (OLD.live IS NULL OR NEW.live IS NULL OR ${changed('live')})
    BEGIN
      UPDATE articles SET editRevision=lower(hex(randomblob(16))),liveRevision=CASE WHEN NEW.live IS NOT NULL THEN lower(hex(randomblob(16))) END
        WHERE id=NEW.id;
    END;
    UPDATE articles SET liveRevision=lower(hex(randomblob(16))) WHERE live IS NOT NULL AND liveRevision IS NULL`)
  const status =
    scope === 'platform'
      ? "'published'"
      : "CASE WHEN live IS NULL THEN 'draft' WHEN draft=live THEN 'published' ELSE 'modified' END"
  const metadata = db.prepare(`
    SELECT id, entityId, evidenceRevision, liveRevision, json_extract(${view},'$.title') AS title,
      json_extract(${view},'$.category') AS category, json_extract(${view},'$.keywords') AS keywords,
      ${status} AS status
    FROM articles WHERE ${view} IS NOT NULL ORDER BY ${sort} DESC,id LIMIT ?`)
  // Fetch the text and the reviewed revision from a single row, in the same
  // visibility scope as the star. Never return a hidden platform draft.
  const preview = db.prepare(`SELECT id,evidenceRevision,${view} AS article,${status} AS status
    FROM articles WHERE entityId=? AND ${view} IS NOT NULL`)
  function reviewDocument(id: string, expected: string) {
    const row = preview.get(id)
    if (!row) return
    const { title, content, keywords, category } = JSON.parse(String(row.article)) as Article
    const revision = reviewRevision({
      id,
      source: scope,
      type: 'document',
      name: title,
      ref: String(row.id),
      revision: row.evidenceRevision ? String(row.evidenceRevision) : undefined,
    })
    if (revision !== expected) return
    return { title, content, keywords, category, status: row.status }
  }
  function catalog(limit: number): SourceDocument[] {
    return metadata.all(limit).map((r) => ({
      id: String(r.entityId),
      ref: String(r.id),
      ...(r.evidenceRevision ? { evidenceRevision: String(r.evidenceRevision) } : {}),
      ...(r.liveRevision ? { liveRevision: String(r.liveRevision) } : {}),
      name: String(r.title),
      source: scope,
      category: r.category ? String(r.category) : undefined,
      keywords: JSON.parse(String(r.keywords ?? '[]')),
      status: r.status as SourceDocument['status'],
    }))
  }
  const model = vectors(join(dir, scope + '-knowledge-vectors.json'))
  const semanticRevision = model === undefined ? 'local-1' : digest(JSON.stringify(model)).toString('hex')
  const index = makeIndex(scope, model)
  const all = db.prepare('SELECT * FROM articles ORDER BY updatedAt DESC')
  // Platform readers must not observe unpublished fields or even a list
  // reorder caused by a private draft edit.
  const published = db.prepare(`SELECT id,entityId,live,publishedAt,verifiedAt,freshnessAt,liveRevision
    FROM articles WHERE live IS NOT NULL ORDER BY publishedAt DESC,id`)
  // Invalidation only: no titles, business IDs, bodies or queries. The
  // journal commits and rolls back with publication, including peer writes.
  const windowSize = 512
  db.exec(`CREATE TABLE IF NOT EXISTS article_changes(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    entity TEXT NOT NULL CHECK(length(entity)=32 AND entity NOT GLOB '*[^0-9a-f]*')
  ) STRICT;
  CREATE INDEX IF NOT EXISTS article_stamp ON articles(liveSeq,entityId) WHERE live IS NOT NULL;
  CREATE TRIGGER IF NOT EXISTS article_changes_stamp AFTER INSERT ON article_changes
    BEGIN UPDATE articles SET liveSeq=NEW.seq WHERE entityId=NEW.entity AND live IS NOT NULL; END;
  CREATE TRIGGER IF NOT EXISTS article_changes_limit AFTER INSERT ON article_changes
    BEGIN DELETE FROM article_changes WHERE seq<=NEW.seq-${windowSize}; END;
  CREATE TRIGGER IF NOT EXISTS article_changes_add AFTER INSERT ON articles WHEN NEW.live IS NOT NULL
    BEGIN INSERT INTO article_changes(entity) VALUES(NEW.entityId); END;
  CREATE TRIGGER IF NOT EXISTS article_changes_remove AFTER DELETE ON articles WHEN OLD.live IS NOT NULL
    BEGIN INSERT INTO article_changes(entity) VALUES(OLD.entityId); END;
  CREATE TRIGGER IF NOT EXISTS article_changes_edit
    AFTER UPDATE OF live, publishedAt, verifiedAt, freshnessAt, entityId, id ON articles
    WHEN (OLD.live IS NOT NULL OR NEW.live IS NOT NULL) AND
      (OLD.live IS NOT NEW.live OR OLD.publishedAt IS NOT NEW.publishedAt OR
       OLD.verifiedAt IS NOT NEW.verifiedAt OR OLD.freshnessAt IS NOT NEW.freshnessAt OR
       OLD.entityId IS NOT NEW.entityId OR OLD.id IS NOT NEW.id)
    BEGIN
      INSERT INTO article_changes(entity) SELECT OLD.entityId
        WHERE OLD.live IS NOT NULL AND (NEW.live IS NULL OR OLD.entityId IS NOT NEW.entityId);
      INSERT INTO article_changes(entity) SELECT NEW.entityId WHERE NEW.live IS NOT NULL;
    END;`)
  const indexed = new Map<string, string>()
  function indexLive(row: Record<string, unknown>) {
    const entity = String(row.entityId)
    const raw = String(row.live)
    // liveRevision tracks the cited content. Publishing an expiry policy
    // alone or verifying the same body deliberately does not rotate it.
    const signature = JSON.stringify([
      row.id,
      row.liveRevision,
      row.publishedAt,
      row.verifiedAt,
      row.freshnessAt,
      digest(raw).toString('hex'),
    ])
    if (indexed.get(entity) === signature) return
    const doc = JSON.parse(raw) as Article
    doc.id = String(row.id)
    index.index(entity, doc, publication(row, doc))
    indexed.set(entity, signature)
  }
  function unindex(entity: string) {
    index.index(entity)
    indexed.delete(entity)
  }
  const version = db.prepare('SELECT seq FROM article_changes ORDER BY seq DESC LIMIT 1')
  // Each current article carries at most one stamp. A reader that missed
  // the journal checks the compact list of live identities for removals,
  // fetching bodies only for newer publications. Legacy rows with NULL
  // stamps are loaded at startup and stamped on their first live change.
  const identities = db.prepare(
    'SELECT entityId FROM articles INDEXED BY article_stamp WHERE live IS NOT NULL',
  )
  const since = db.prepare(`SELECT id,entityId,live,publishedAt,verifiedAt,freshnessAt,liveRevision
    FROM articles WHERE live IS NOT NULL AND liveSeq>?`)
  // Group before joining, so the body is read once per changed entity.
  const delta = db.prepare(`SELECT d.entity AS entityId,d.n,d.latest,a.id,a.live,a.liveRevision,
    a.publishedAt,a.verifiedAt,a.freshnessAt FROM
    (SELECT entity,count(*) AS n,max(seq) AS latest FROM article_changes WHERE seq>? GROUP BY entity) d
    LEFT JOIN articles a ON a.entityId=d.entity AND a.live IS NOT NULL`)
  const head = () => Number(version.get()?.seq ?? 0)
  // A complete read and its cursor must describe the same SQLite snapshot.
  function snapshotRead<T>(read: (sequence: number) => T) {
    db.exec('SAVEPOINT knowledge_read')
    try {
      return read(head())
    } finally {
      db.exec('RELEASE knowledge_read')
    }
  }
  let indexedVersion = -1
  function refreshIndex() {
    const current = head()
    if (indexedVersion === current) return
    const size = current - indexedVersion
    if (indexedVersion >= 0 && size > 0 && size <= windowSize) {
      // Include any whole commits since head(), not a mixture of their
      // new contents and an older list of changed entities.
      const rows = delta.all(indexedVersion)
      const latest = rows.reduce((n, r) => Math.max(n, Number(r.latest)), current)
      if (rows.reduce((n, r) => n + Number(r.n), 0) === latest - indexedVersion) {
        for (const row of rows) {
          if (row.live) indexLive(row)
          else unindex(String(row.entityId))
        }
        indexedVersion = latest
        return
      }
    }
    // Startup or window rollover. Only re-tokenize changed documents.
    indexedVersion = snapshotRead((sequence) => {
      const missing = new Set(indexed.keys())
      const rollover = indexedVersion >= 0 && sequence > indexedVersion
      if (rollover) for (const row of identities.iterate()) missing.delete(String(row.entityId))
      const rows = rollover ? since.iterate(indexedVersion) : published.iterate()
      for (const row of rows) {
        indexLive(row)
        if (!rollover) missing.delete(String(row.entityId))
      }
      for (const id of missing) unindex(id)
      return sequence
    })
  }
  refreshIndex()
  const lookup = db.prepare('SELECT * FROM articles WHERE id=?')
  const write = db.prepare(
    `INSERT INTO articles(id,draft,updatedAt,entityId,editRevision)
     VALUES(?,?,?,lower(hex(randomblob(16))),lower(hex(randomblob(16))))
     ON CONFLICT(id) DO UPDATE SET draft=excluded.draft,updatedAt=excluded.updatedAt,editRevision=excluded.editRevision`,
  )
  const publish = db.prepare(
    'UPDATE articles SET live=draft,publishedAt=?,freshnessAt=?,publishedHash=?,verifiedAt=? WHERE id=?',
  )
  function publishBody(doc: Article, row: Record<string, unknown>, now: number) {
    const hash = bodyHash(doc)
    const previous = row.live ? (JSON.parse(String(row.live)) as Article) : undefined
    const sameBody = hash === (row.publishedHash ?? (previous && bodyHash(previous)))
    const priorAge = previous ? originalAge(row, previous) : Number(row.freshnessAt ?? now)
    const publishedAt = sameBody && previous ? Number(row.publishedAt ?? now) : now
    // Even a withdrawn document keeps its last digest and age, never its
    // withdrawn text. Re-importing new metadata alone cannot rejuvenate it.
    const freshnessAt = Math.min(now, doc.sourceUpdatedAt ?? now, sameBody ? priorAge : now)
    publish.run(
      publishedAt,
      freshnessAt,
      hash,
      sameBody && row.verifiedAt != null ? Number(row.verifiedAt) : null,
      doc.id,
    )
  }
  function list(editable: boolean): DocumentEntry[] {
    return (editable ? all : published).all().map((r) => {
      const live = r.live ? (JSON.parse(String(r.live)) as Article) : undefined
      return {
        ...(editable ? JSON.parse(String(r.draft)) : live),
        entityId: String(r.entityId),
        updatedAt: editable ? r.updatedAt : r.publishedAt,
        publishedAt: r.publishedAt || undefined,
        ...(live && publication(r, live)),
        modified: editable && !!r.live && r.draft !== r.live,
        revision: editable ? fingerprint(r) : undefined,
        live: editable && r.draft !== r.live ? live : undefined,
      }
    })
  }
  function unchanged(id: string, expected: string | null) {
    const row = lookup.get(id)
    return row ? expected === fingerprint(row) : expected === null
  }
  function verify(id: string, expected: string) {
    db.exec('BEGIN IMMEDIATE')
    const now = Date.now()
    try {
      const row = lookup.get(id)
      const live = row?.live ? (JSON.parse(String(row.live)) as Article) : undefined
      if (
        !row ||
        !live ||
        row.live !== row.draft ||
        fingerprint(row) !== expected ||
        now - publication(row, live).freshnessAt < (live.reviewAfterDays ?? 90) * 86400000
      ) {
        db.exec('ROLLBACK')
        return
      }
      db.prepare('UPDATE articles SET verifiedAt=? WHERE id=?').run(now, id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    refreshIndex()
    return now
  }
  function release(items: { id: string; revision: string }[]) {
    check(new Set(items.map((item) => item.id)).size === items.length, '请勿重复选择同一篇知识')
    const now = Date.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const item of items) {
        const row = lookup.get(item.id)
        if (!row || row.live === row.draft || item.revision !== fingerprint(row)) {
          db.exec('ROLLBACK')
          return false
        }
        const doc = JSON.parse(String(row.draft)) as Article
        publishBody(doc, row, now)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    refreshIndex()
    return true
  }
  function save(docs: Article[], live: boolean, expected?: string | null) {
    check(new Set(docs.map((d) => d.id)).size === docs.length, '批次中存在重复的文档标识')
    const now = Date.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const input of docs) {
        let doc = input
        const previous = lookup.get(doc.id)
        // Compare inside the same writer transaction as the mutation. A
        // separate process can commit between request validation and BEGIN.
        if (expected !== undefined && expected !== (previous ? fingerprint(previous) : null)) {
          db.exec('ROLLBACK')
          return false
        }
        // Legacy connectors don't send expiry settings. Do not silently
        // turn a configured suspension into a ranking penalty on resync.
        if (input.pauseWhenDue === undefined && previous?.draft) {
          const prior = JSON.parse(String(previous.draft)) as Article
          if (prior.pauseWhenDue)
            doc = {
              ...input,
              pauseWhenDue: true,
              reviewAfterDays: input.reviewAfterDays ?? prior.reviewAfterDays,
            }
        }
        let draft = snapshot(doc)
        if (
          previous?.live &&
          previous.live !== draft &&
          snapshot(JSON.parse(String(previous.live))) === draft
        )
          draft = String(previous.live)
        if (previous?.draft !== draft) write.run(doc.id, draft, now)
        if (live) publishBody(doc, previous ?? {}, now)
      }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    if (live) refreshIndex()
    return true
  }
  function remove(id: string, withdraw: boolean, expected?: string | null) {
    let entityId: string
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = lookup.get(id)
      if (expected !== undefined && expected !== (row ? fingerprint(row) : null)) {
        db.exec('ROLLBACK')
        return false
      }
      check(row, '文档不存在')
      entityId = String(row.entityId)
      if (withdraw) {
        const live = row.live ? (JSON.parse(String(row.live)) as Article) : undefined
        db.prepare(
          `UPDATE articles SET live=NULL,publishedAt=NULL,publishedHash=?,freshnessAt=?${scope === 'platform' ? ',entityId=lower(hex(randomblob(16)))' : ''} WHERE id=?`,
        ).run(live ? bodyHash(live) : row.publishedHash, live ? originalAge(row, live) : row.freshnessAt, id)
      } else db.prepare('DELETE FROM articles WHERE id=?').run(id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    refreshIndex()
    if (!withdraw || scope === 'platform') for (const notify of removed) notify(entityId)
    return true
  }
  function rotate() {
    const token = randomBytes(32).toString('base64url')
    db.prepare('INSERT OR REPLACE INTO integration VALUES(1,?)').run(digest(token))
    return token
  }
  function revoke() {
    db.exec('DELETE FROM integration')
  }
  function hash() {
    return db.prepare('SELECT hash FROM integration').get()?.hash as Uint8Array | undefined
  }
  return {
    db,
    catalog,
    removed,
    reviewDocument,
    save,
    release,
    verify,
    unchanged,
    list,
    remove,
    rotate,
    revoke,
    hash,
    replaySnapshot(now: number) {
      refreshIndex()
      const version = indexedVersion
      const until = index.nextPause(now)
      return { until, current: (at: number) => now <= at && at < until && head() === version }
    },
    get indexVersion() {
      return indexedVersion
    },
    view(editable: boolean) {
      return snapshotRead((sequence) => ({ sequence, items: list(editable) }))
    },
    semanticRevision,
    // Refresh once for the two recall lanes and all graph lookups in this synchronous request.
    snapshot() {
      refreshIndex()
      return index
    },
    semanticStatus: index.semanticStatus,
    hasVectors: index.hasVectors,
    search(...args: Parameters<typeof index.search>) {
      refreshIndex()
      return index.search(...args)
    },
    promptFilter() {
      refreshIndex()
      return { canStream: index.unrestricted(), filterCopies: index.filterCopies, isCurrent: index.isCurrent }
    },
    close() {
      db.close()
    },
  }
}
