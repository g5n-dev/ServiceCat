import { isSqliteBusy } from './sqliteError.ts'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Router, type RequestHandler } from 'express'
import { z } from 'zod'
import type {
  Article,
  DocumentEntry,
  KnowledgeScope,
  Match,
  PausedMatch,
  SearchExplanation,
} from '../knowledge.ts'
import type { openStore } from './store.ts'
import { check } from './config.ts'
import { staleReplay } from './replayRequest.ts'
import { feeEvidence, serviceFeeText } from './feeEvidence.ts'
import { pauseCopies } from './knowledgeCopies.ts'
import {
  knowledgeAlias,
  knowledgeTopic,
  normalize,
  terms,
  type LookupStatus,
  type PauseCheck,
} from './knowledgeQuery.ts'
import { ontology, reviewRevision, type SourceDocument } from './ontology.ts'

const key = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/)
const fields = z.object({
  title: z.string().trim().min(1).max(100),
  category: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^\x00-\x1f\x7f]+$/)
    .optional(),
  content: z.string().trim().min(1).max(60000),
  keywords: z.array(z.string().trim().min(2).max(64)).max(30).default([]),
  sourceUpdatedAt: z
    .number()
    .int()
    .positive()
    .refine((at) => at <= Date.now())
    .optional(),
  reviewAfterDays: z.number().int().min(1).max(3650).optional(),
  pauseWhenDue: z.boolean().optional(),
})
const batch = z
  .object({
    documents: z
      .array(fields.extend({ id: key }).strict())
      .min(1)
      .max(100),
  })
  .strict()
const digest = (token: string) => createHash('sha256').update(token).digest()
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const review = z
  .object({
    items: z
      .array(z.object({ id: key, revision }).strict())
      .min(1)
      .max(100),
  })
  .strict()
const conflict = '知识内容已变更，请重新打开并核对最新版本。'
function fingerprint(row: Record<string, unknown>) {
  // Preserve legacy locks until the first edit. New writes rotate even if
  // the clock has not ticked or a public document ID is reused.
  const values = [row.id, row.draft, row.updatedAt, row.live, row.publishedAt]
  if (row.editRevision != null) values.push(row.editRevision)
  if (row.verifiedAt != null) values.push(row.verifiedAt)
  return digest(JSON.stringify(values)).toString('hex')
}
const stop = new Set([
  '可以',
  '请问',
  '你好',
  '如何',
  '什么',
  '一个',
  '有没',
  '没有',
  '怎么',
  '么办',
  '一下',
  '多少',
  '需要',
  '帮我',
  '在哪',
  '是否',
  '多久',
  '我想',
  '想问',
  '请帮',
  '能否',
  '的时',
  '时候',
  '我的',
  '办理',
  '我们',
  '咨询',
  '规定',
])
// Titles, keywords, bodies and query terms are already normalized.
function words(text: string) {
  const pairs = new Set<string>()
  for (let i = 0; i < text.length - 1; i++) {
    const term = text.slice(i, i + 2)
    if (!stop.has(term)) pairs.add(term)
  }
  return pairs
}
type Publication = { publishedAt: number; freshnessAt: number; verifiedAt?: number; liveRevision?: string }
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
type Segment = Publication & {
  sourceUpdatedAt?: number
  reviewAfterDays: number
  pauseAt?: number
  entityId?: string
  id: string
  title: string
  header: string
  keywords: string[]
  passage: string
  partial?: boolean
  body: string
}
function rank(match: Match) {
  return match.rankScore ?? match.score
}
function segmentWords(item: Segment) {
  // A title's last character and the next keyword's first never form a term.
  const result = words(item.body)
  for (const field of [item.header, ...item.keywords]) for (const key of words(field)) result.add(key)
  return result
}
// Index only published text. Intersections use postings lists so a new message
// need not scan the corpus, and no request can pass an arbitrary tenant id.
function makeIndex(scope: KnowledgeScope) {
  const postings = new Map<string, Set<Segment>>()
  const chunks = new Map<string, Segment[]>()
  const copies = pauseCopies()
  function index(entityId: string, doc?: Article, publication?: Publication) {
    for (const old of chunks.get(entityId) || []) {
      for (const term of segmentWords(old)) {
        const list = postings.get(term)
        list?.delete(old)
        if (!list?.size) postings.delete(term)
      }
    }
    chunks.delete(entityId)
    copies.remove(entityId)
    if (!doc || !publication) return
    const reviewAfterDays = doc.reviewAfterDays ?? 90
    const pauseAt = doc.pauseWhenDue ? publication.freshnessAt + reviewAfterDays * 86400000 : undefined
    if (pauseAt !== undefined) copies.add(entityId, doc.content, pauseAt)
    const header = normalize(doc.title)
    const keywords = doc.keywords.map(normalize)
    const parts: Segment[] = []
    const paragraphs = doc.content.split(/\n\s*\n/).filter((p) => p.trim())
    // A detached heading or exception can qualify another paragraph.
    // Do not quote a truncated or context-dependent section in isolation.
    const partial =
      paragraphs.some((p) => p.length > 680) ||
      (paragraphs.length > 1 &&
        paragraphs.some((p) => !/费|\bfees?\b/i.test(p) || /除外|不适用|例外|除非/.test(p)))
    for (const para of paragraphs) {
      for (let at = 0; at < para.length; at += 620) {
        const passage = para.slice(at, at + 680).trim()
        if (!passage) continue
        const item = {
          ...publication,
          sourceUpdatedAt: doc.sourceUpdatedAt,
          reviewAfterDays,
          pauseAt,
          entityId,
          id: doc.id,
          title: doc.title,
          header,
          keywords,
          passage,
          ...(partial && { partial }),
          body: normalize(passage),
        }
        parts.push(item)
        for (const term of segmentWords(item)) {
          let list = postings.get(term)
          if (!list) postings.set(term, (list = new Set()))
          list.add(item)
        }
        if (at + 680 >= para.length) break
      }
    }
    chunks.set(entityId, parts)
  }
  function search(
    raw: string,
    now = Date.now(),
    paused?: PauseCheck,
    exactLabel = false,
    fee?: ReturnType<typeof feeEvidence>,
  ): Match[] {
    const topic = knowledgeTopic(raw)
    const full = normalize(topic)
    const text = exactLabel ? full : terms(topic)
    const keys = words(text)
    const hits = new Map<Segment, number>()
    for (const term of keys) {
      const list = postings.get(term)
      if (list)
        for (const item of list) {
          // Evaluate against the request clock even when the index has not
          // changed. The normal path never scores or ranks an expired passage.
          if (!paused && item.pauseAt !== undefined && now >= item.pauseAt) continue
          hits.set(item, (hits.get(item) || 0) + 1)
        }
    }
    // Look up the actual service as well as the customer wording. A
    // second applicable price may have no matching question keywords.
    if (fee)
      for (const label of fee.recall) {
        const list = postings.get(label.slice(0, 2))
        if (list) for (const item of list) if (!hits.has(item)) hits.set(item, 0)
      }
    const best = new Map<string, Match>()
    for (const [item, overlap] of hits) {
      if (exactLabel && item.header !== text && !item.keywords.includes(text)) continue
      if (fee && item.partial) continue
      if (!fee && (serviceFeeText(item.title) || serviceFeeText(item.passage))) continue
      const price = fee?.assess(item)
      if (fee && !price) {
        if (item.pauseAt === undefined || now < item.pauseAt) fee.checkMixed(item)
        continue
      }
      const phrase = [item.header, ...item.keywords]
        .filter((k) => k.length >= 2 && (full.includes(k) || text.includes(k)))
        .reduce((longest, k) => Math.max(longest, k.length), 0)
      const title = [...keys].filter((k) => item.header.includes(k)).length
      const coverage = overlap / keys.size
      const first = text.slice(0, 2)
      const subject =
        item.header.includes(first) ||
        item.body.includes(first) ||
        item.keywords.some((k) => k.includes(first))
      // A shared suffix such as 保修 in 手机保修 and 耳机保修 is insufficient.
      if (!fee?.recall.length) {
        if (text.length >= 4 && !subject && phrase < 3 && coverage < 1) continue
        if (phrase < 3 && text.length > 2 && (overlap < 2 || coverage < 0.42)) continue
        if (text.length === 2 && !phrase && !title) continue
      }
      if (item.pauseAt !== undefined && now >= item.pauseAt) {
        // Only count documents that would qualify on relevance. Neither their
        // text nor their score can enter the eligible set or consume a slot.
        if (!paused) continue
        if ('found' in paused) {
          paused.found = true
          continue
        }
        const key = scope + '/' + item.id
        if (!paused.has(key))
          paused.set(key, {
            id: item.id,
            scope,
            title: item.title,
            entityId: item.entityId,
            liveRevision: item.liveRevision,
            freshnessAt: item.freshnessAt,
            reviewAfterDays: item.reviewAfterDays,
            freshnessDays: Math.floor((now - item.freshnessAt) / 86400000),
          })
        continue
      }
      if (price) fee?.record(price)
      const score = Math.min(
        100,
        Math.round(
          (phrase ? 30 : 0) + Math.min(title * 8, 24) + 36 * coverage + (item.body.includes(text) ? 10 : 0),
        ),
      )
      if ((best.get(item.id)?.score ?? -1) >= score) continue
      // Admission and passage selection depend only on relevance. A missed
      // review costs two points per cycle, capped below the local preference.
      const freshnessDays = Math.max(0, Math.floor((now - item.freshnessAt) / 86400000))
      const freshnessPenalty = Math.min(6, 2 * Math.floor(freshnessDays / item.reviewAfterDays))
      best.set(item.id, {
        id: item.id,
        entityId: item.entityId,
        liveRevision: item.liveRevision,
        scope,
        title: item.title,
        passage: item.passage,
        score,
        publishedAt: item.publishedAt,
        verifiedAt: item.verifiedAt,
        sourceUpdatedAt: item.sourceUpdatedAt,
        reviewAfterDays: item.reviewAfterDays,
        freshnessAt: item.freshnessAt,
        freshnessDays,
        freshnessPenalty,
        ...(item.pauseAt !== undefined && { pauseAt: item.pauseAt }),
        rankScore: score - freshnessPenalty + (scope === 'tenant' ? 12 : 0),
      })
    }
    return [...best.values()]
      .sort((a, b) => rank(b) - rank(a) || b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, 5)
  }
  function isCurrent(entityId: string, revision: string, now: number) {
    const first = chunks.get(entityId)?.[0]
    return first?.liveRevision === revision && (first.pauseAt === undefined || first.pauseAt > now)
  }
  return { index, search, filterCopies: copies.filter, isCurrent, nextPause: copies.nextPause }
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
  const index = makeIndex(scope)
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
  function release(items: z.infer<typeof review>['items']) {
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
    // Read the publication journal itself. The in-memory index may not
    // have observed a peer process's latest commit until the next lookup.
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
    search(...args: Parameters<typeof index.search>) {
      refreshIndex()
      return index.search(...args)
    },
    promptFilter() {
      refreshIndex()
      return { filterCopies: index.filterCopies, isCurrent: index.isCurrent }
    },
    close() {
      db.close()
    },
  }
}

type Library = ReturnType<typeof library>
async function pull(url: string, token?: string) {
  const target = new URL(url)
  check(
    !target.username &&
      !target.password &&
      !target.hash &&
      !target.search &&
      (target.protocol === 'https:' ||
        (target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname))),
    '需要 HTTPS 或本机 HTTP，地址中不可包含凭证或查询参数',
  )
  const response = await fetch(target, {
    method: 'GET',
    redirect: 'error',
    headers: { Accept: 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    signal: AbortSignal.timeout(10000),
  }).catch(() => {
    throw new Error('读取企业接口失败，请检查连接与授权')
  })
  check(response.ok && response.body, '企业接口未返回数据')
  const parts: Buffer[] = []
  let total = 0
  for await (const part of response.body) {
    total += part.byteLength
    check(total <= 4000000, '单次同步最多 4 MB')
    parts.push(Buffer.from(part))
  }
  return batch.parse(JSON.parse(Buffer.concat(parts).toString('utf8')))
}
export function knowledgeService(
  dir: string,
  shared: Library,
  platform: boolean,
  store: ReturnType<typeof openStore>,
) {
  const local = library(dir, 'tenant')
  const router = Router()
  let closed = false
  const indexVersion = (tenant: number, platform: number) =>
    digest(JSON.stringify([dir, tenant, platform])).toString('hex')
  function lookup(text: string, now: number, paused?: PauseCheck) {
    // Prefer local answers for comparable matches. A weak overlap must not
    // hide a substantially better platform match.
    const fee = feeEvidence(text, store.state.rules)
    const alias =
      !fee?.recall.length && /营业时间|包邮/.test(text)
        ? knowledgeAlias(terms(knowledgeTopic(text), true))
        : undefined
    // An explicit pause on the original wording must also take precedence
    // for plain searches without an operator's explanation map.
    const check = paused ?? (alias ? { found: false } : undefined)
    let hits = [...local.search(text, now, check, false, fee), ...shared.search(text, now, check, false, fee)]
    const anyPaused = () => check && ('found' in check ? check.found : check.size > 0)
    let matchedAlias: string | undefined
    if (alias && !hits.length && !anyPaused()) {
      hits = [...local.search(alias, now, paused, true, fee), ...shared.search(alias, now, paused, true, fee)]
      if (hits.length || anyPaused()) matchedAlias = alias
    }
    if (fee?.conflict) {
      // Prevent an unversioned agent note from resolving a conflict.
      if (paused && 'found' in paused) paused.feeConflict = true
      hits = []
    }
    const feeIssue =
      !fee || hits.length ? undefined : fee.conflict ? ('conflict' as const) : ('scope' as const)
    return {
      hits: hits.sort((a, b) => rank(b) - rank(a)).slice(0, 8),
      matchedAlias,
      feeIssue,
      feeQuery: fee ? (true as const) : undefined,
    }
  }
  function search(text: string, now = Date.now(), paused?: PauseCheck) {
    return lookup(text, now, paused).hits
  }
  function promptFilter(now = Date.now()) {
    const tenant = local.promptFilter()
    const platform = shared.promptFilter()
    return {
      filterCopies: (text: string) => platform.filterCopies(tenant.filterCopies(text, now), now),
      isCurrent(scope: KnowledgeScope, entityId: string, revision: string) {
        return (scope === 'tenant' ? tenant : platform).isCurrent(entityId, revision, now)
      },
    }
  }
  function audit(action: string, scope: KnowledgeScope, operator: string, count = 1, ids?: string[]) {
    store.emit('knowledge.' + action, '', { scope, operator, count, ids })
    store.save()
  }
  const sync: RequestHandler = (req, res) => {
    const token = local.hash()
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') || '')
    if (!match || !token || !timingSafeEqual(token, digest(match[1]))) {
      res.status(401).json({ error: '此租户未授权知识同步' })
      return
    }
    const { documents } = batch.parse(req.body)
    local.save(documents, false)
    audit('sync', 'tenant', '企业接口', documents.length)
    res.json({ drafts: documents.length })
  }
  router.use((_req, res, next) => {
    if (!['admin', 'operator'].includes(res.locals.user.role)) {
      res.status(403).json({ error: '没有此操作的权限' })
      return
    }
    next()
  })
  const graph = ontology(local.db, store.state, local.catalog, shared.catalog, (operator, id) =>
    audit('ontology', 'tenant', operator, 1, [id]),
  )
  shared.removed.add(graph.detach)
  router.use('/ontology', graph.router)
  router.get('/review-document', (req, res) => {
    const { scope, nodeId, nodeRevision } = z
      .strictObject({
        scope: z.enum(['tenant', 'platform']),
        nodeId: z.string().regex(/^[a-f0-9]{32}$/),
        nodeRevision: revision,
      })
      .parse(req.query)
    const doc = (scope === 'tenant' ? local : shared).reviewDocument(nodeId, nodeRevision)
    res.set('Cache-Control', 'private, no-store')
    if (!doc) return res.status(409).json({ error: '文档已更新或撤回，请重新读取标签后核对。' })
    res.json(doc)
  })
  function replayStamp(now: number) {
    const tenant = local.replaySnapshot(now)
    const platform = shared.replaySnapshot(now)
    const version = indexVersion(local.indexVersion, shared.indexVersion)
    // Crossing a suspension boundary invalidates a displayed report even
    // when no publication was edited. Never send document details here.
    const until = Math.min(tenant.until, platform.until)
    return {
      indexVersion: version,
      replayVersion: digest(JSON.stringify([version, until])).toString('hex'),
      current() {
        const at = Date.now()
        return !closed && tenant.current(at) && platform.current(at)
      },
    }
  }
  router.get('/index-version', (_req, res) => {
    res.set('Cache-Control', 'private, no-store')
    try {
      const stamp = replayStamp(Date.now())
      if (!stamp.current()) return res.status(409).json(staleReplay)
      res.json({ indexVersion: stamp.indexVersion, replayVersion: stamp.replayVersion })
    } catch (error) {
      if (isSqliteBusy(error)) return res.status(409).json(staleReplay)
      throw error
    }
  })
  router.get('/', (_req, res) => {
    const canManagePlatform = platform && res.locals.user.role === 'admin'
    const tenant = local.view(true)
    const common = shared.view(canManagePlatform)
    res.json({
      indexVersion: indexVersion(tenant.sequence, common.sequence),
      tenant: tenant.items,
      platform: common.items,
      tokenActive: !!local.hash(),
      canManagePlatform,
    })
  })
  router.post('/search', (req, res) => {
    const query = z.string().trim().min(1).max(500).parse(req.body.query)
    if (!z.boolean().optional().parse(req.body.explain)) {
      res.json(search(query))
      return
    }
    const evaluatedAt = Date.now()
    const paused = new Map<string, PausedMatch>()
    const { hits, matchedAlias, feeIssue, feeQuery } = lookup(query, evaluatedAt, paused)
    const dueAt = (item: PausedMatch) => item.freshnessAt + item.reviewAfterDays * 86400000
    res.json({
      hits,
      matchedAlias,
      feeQuery,
      feeIssue,
      indexVersion: indexVersion(local.indexVersion, shared.indexVersion),
      evaluatedAt,
      pausedCount: paused.size,
      paused: [...paused.values()]
        .sort((a, b) => dueAt(a) - dueAt(b) || a.scope.localeCompare(b.scope) || a.id.localeCompare(b.id))
        .slice(0, 8),
    } satisfies SearchExplanation)
  })
  router.post('/import', (req, res) => {
    const { documents } = batch.parse(req.body)
    local.save(documents, false)
    audit('imported', 'tenant', res.locals.user.name, documents.length)
    res.json({ drafts: documents.length })
  })
  router.post('/pull', async (req, res) => {
    if (res.locals.user.role !== 'admin') {
      res.status(403).json({ error: '没有此操作的权限' })
      return
    }
    const { url, token } = z
      .object({ url: z.string().max(2000), token: z.string().trim().max(4096).optional() })
      .strict()
      .parse(req.body)
    const { documents } = await pull(url, token)
    check(!closed, '租户已停用')
    local.save(documents, false)
    audit('pulled', 'tenant', res.locals.user.name, documents.length)
    res.json({ drafts: documents.length })
  })
  router
    .route('/token')
    .post((_req, res) => {
      if (res.locals.user.role !== 'admin') {
        res.status(403).json({ error: '没有此操作的权限' })
        return
      }
      res.json({ token: local.rotate() })
      audit('authorized', 'tenant', res.locals.user.name)
    })
    .delete((_req, res) => {
      if (res.locals.user.role !== 'admin') {
        res.status(403).json({ error: '没有此操作的权限' })
        return
      }
      local.revoke()
      audit('revoked', 'tenant', res.locals.user.name)
      res.json({ ok: true })
    })
  router.post('/:scope/publish', (req, res) => {
    const scope = z.enum(['platform', 'tenant']).parse(req.params.scope)
    if (scope === 'platform' && (!platform || res.locals.user.role !== 'admin')) {
      res.status(403).json({ error: '仅平台管理员可发布平台知识' })
      return
    }
    const { items } = review.parse(req.body)
    const target = scope === 'platform' ? shared : local
    if (!target.release(items)) {
      res.status(409).json({ error: conflict })
      return
    }
    audit(
      'published',
      scope,
      res.locals.user.name,
      items.length,
      items.map((item) => item.id),
    )
    res.json({ published: items.length })
  })
  router.use('/:scope/documents/:id', (req, res, next) => {
    const scope = z.enum(['platform', 'tenant']).parse(req.params.scope)
    if (scope === 'platform' && (!platform || res.locals.user.role !== 'admin')) {
      res.status(403).json({ error: '仅平台管理员可发布平台知识' })
      return
    }
    const target = scope === 'platform' ? shared : local
    const id = key.parse(req.params.id)
    if (req.method === 'POST' && req.path === '/verify') {
      const input = z.strictObject({ revision }).parse(req.body)
      const verifiedAt = target.verify(id, input.revision)
      if (!verifiedAt) {
        res.status(409).json({ error: '知识已变更、未到期或有待发布的草稿，请刷新后重试。' })
        return
      }
      audit('verified', scope, res.locals.user.name, 1, [id])
      res.json({ ok: true, verifiedAt })
      return
    }
    const expected = revision.nullable().optional().parse(req.body?.revision)
    let applied: boolean
    let action = ''
    if (req.method === 'PUT' && req.path === '/') {
      const {
        publish,
        revision: _revision,
        ...article
      } = fields
        .extend({ publish: z.boolean().default(false), revision: revision.nullable().optional() })
        .strict()
        .parse(req.body)
      applied = target.save([{ id, ...article }], publish, expected)
      action = publish ? 'published' : 'saved'
    } else if (req.method === 'POST' && req.path === '/withdraw') {
      applied = target.remove(id, true, expected)
      action = 'withdrawn'
    } else if (req.method === 'DELETE' && req.path === '/') {
      applied = target.remove(id, false, expected)
      action = 'deleted'
    } else return next()
    if (!applied) {
      res.status(409).json({ error: conflict })
      return
    }
    audit(action, scope, res.locals.user.name, 1, [id])
    res.json({ ok: true })
  })
  return {
    router,
    directory: graph.directory,
    sync,
    search,
    promptFilter,
    // Every row, including both sides of a branch, evaluates freshness
    // at the same instant. A publication or withdrawal invalidates the run.
    replayRead() {
      const now = Date.now()
      const { replayVersion: version, current } = replayStamp(now)
      // Prefixes recur across samples. Cache only for this read, with the
      // pause bit as well as hits, never an operator's mutable explanation.
      const memo = new Map<string, { hits: Match[]; status: LookupStatus }>()
      return {
        version,
        search(text: string, _time?: number, paused?: PauseCheck) {
          if (text.length > 512 || (paused && (!('found' in paused) || paused.found || paused.feeConflict)))
            return search(text, now, paused)
          let entry = memo.get(text)
          if (!entry) {
            const check = { found: false }
            const hits = search(text, now, check)
            entry = { hits, status: check }
            if (memo.size < 64) memo.set(text, entry)
          }
          if (paused) Object.assign(paused, entry.status)
          return entry.hits.map((hit) => ({ ...hit }))
        },
        promptFilter: () => promptFilter(now),
        current,
      }
    },
    close() {
      closed = true
      shared.removed.delete(graph.detach)
      local.close()
    },
  }
}
