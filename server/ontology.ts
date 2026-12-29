import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Router } from 'express'
import { z } from 'zod'
import {
  ontologyLimits as limits,
  identifierPrefix,
  manualNodeTypes,
  manualEdgeTypes,
  type Ontology,
  type OntologyNode,
  type OntologyEdge,
  type CaseTag,
  type EdgeType,
} from '../ontology.ts'
import type { State } from '../shared.ts'
import { check } from './config.ts'

import type { SourceDocument } from './knowledgeRevision.ts'
export { reviewRevision, type SourceDocument } from './knowledgeRevision.ts'

type Catalog = (limit: number) => SourceDocument[]
const random = () => randomBytes(16).toString('hex')
const hash = (...key: string[]) => createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32)
const canonical = (text: string) => text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
const id = z.string().regex(/^[0-9a-f]{32}$/)
const description = z
  .string()
  .trim()
  .max(limits.description)
  .regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/)
  .default('')
// Store a bounded literal prefix and digit count, never a caller's regex.
const identifier = z
  .object({
    kind: z.enum(['order', 'product']),
    prefix: z.string().regex(identifierPrefix).toUpperCase(),
    digits: z.number().int().min(1).max(16),
  })
  .strict()
const node = z
  .object({
    type: z.enum(manualNodeTypes),
    name: z
      .string()
      .trim()
      .min(1)
      .max(limits.name)
      .regex(/^[^\x00-\x1f\x7f]+$/),
    description,
    identifier: identifier.nullish(),
  })
  .strict()
const edge = z.object({ from: id, to: id, type: z.enum(manualEdgeTypes), description }).strict()
const revision = z.object({ revision: id }).strict()
const tagBody = z
  .object({
    sessionId: z.string().min(1).max(128),
    messageId: z.string().min(1).max(128),
    nodeId: id,
  })
  .strict()

// Root entities and their typed relationships take priority over keywords.
// Avoid processing unbounded article bodies or materializing a dense keyword clique.
function project(state: State, tenant: Catalog, platform: Catalog, reviewing = false): Ontology {
  const nodes = new Map<string, OntologyNode>()
  const edges = new Map<string, OntologyEdge>()
  let truncated = false
  const roots = limits.autoNodes / 4
  const bounded = <T>(items: T[]) => {
    if (items.length > roots) truncated = true
    return items.slice(0, roots)
  }
  const docs = [...bounded(tenant(roots + 1)), ...bounded(platform(roots + 1))]
  const rules = bounded(state.rules)
  const referenced = new Set(rules.map((r) => r.capabilityId))
  const capabilities = new Map(state.capabilities.filter((c) => referenced.has(c.id)).map((c) => [c.id, c]))
  const add = (item: OntologyNode) => {
    const old = nodes.get(item.id)
    if (old) {
      if (old.source !== item.source) old.source = 'shared'
      return true
    }
    if (nodes.size >= limits.autoNodes) {
      truncated = true
      return false
    }
    nodes.set(item.id, item)
    return true
  }
  const link = (from: string, to: string, type: EdgeType, source: OntologyEdge['source']) => {
    if (!nodes.has(from) || !nodes.has(to) || from === to) return
    if (edges.size >= limits.autoEdges) {
      truncated = true
      return
    }
    const id = hash('edge', from, type, to)
    edges.set(id, { id, from, to, type, source })
  }
  const describe = (
    from: string,
    type: 'category' | 'keyword',
    name: string,
    relation: EdgeType,
    source: OntologyNode['source'],
  ) => {
    if (edges.size >= limits.autoEdges) {
      truncated = true
      return
    }
    const key = canonical(name)
    if (!key) return
    const id = hash(type, key)
    if (add({ id, name: name.trim(), type, source })) link(from, id, relation, source)
  }
  for (const { id, ref, name, source, status, evidenceRevision, liveRevision } of docs)
    add({
      id,
      type: 'document',
      ref,
      name,
      source,
      status,
      ...(reviewing && evidenceRevision && { revision: evidenceRevision }),
      ...(!reviewing && liveRevision && { liveRevision }),
    })
  const intent = (ref: string) => hash('intent', ref)
  for (const rule of rules)
    add({
      id: intent(rule.id),
      name: rule.name,
      type: 'intent',
      source: 'rule',
      ref: rule.id,
      description: rule.type,
      status: rule.enabled ? 'enabled' : 'disabled',
    })
  for (const rule of rules) {
    const from = intent(rule.id)
    if (rule.parentId) link(intent(rule.parentId), from, 'hasChild', 'rule')
    const cap = capabilities.get(rule.capabilityId)
    if (cap) {
      const to = hash('capability', cap.id)
      add({
        id: to,
        name: cap.name,
        type: 'capability',
        source: 'rule',
        ref: cap.id,
        status: cap.enabled ? 'enabled' : 'disabled',
      })
      link(from, to, 'invokes', 'rule')
    }
  }
  for (const doc of docs)
    describe(
      doc.id,
      'category',
      doc.category || (doc.source === 'platform' ? '平台知识' : '企业知识'),
      'belongsTo',
      doc.source,
    )
  for (const rule of rules) {
    const prefix = rule.type.split('.')[0]
    if (prefix && prefix !== rule.type) describe(intent(rule.id), 'category', prefix, 'belongsTo', 'rule')
  }
  for (const rule of rules)
    for (const word of rule.keywords) describe(intent(rule.id), 'keyword', word, 'triggeredBy', 'rule')
  for (const doc of docs)
    for (const word of doc.keywords) describe(doc.id, 'keyword', word, 'hasKeyword', doc.source)
  return { nodes: [...nodes.values()], edges: [...edges.values()], truncated }
}

function validateEdge(edges: OntologyEdge[], candidate: z.infer<typeof edge>) {
  const { from, to, type } = candidate
  check(from !== to, '关系两端不能是同一实体')
  const symmetric = type === 'related' || type === 'synonym'
  const children = new Map<string, string[]>()
  for (const e of edges) {
    if (e.type !== type) continue
    check(
      !((e.from === from && e.to === to) || (symmetric && e.from === to && e.to === from)),
      '该关系已存在',
    )
    if (!children.has(e.from)) children.set(e.from, [])
    children.get(e.from)!.push(e.to)
  }
  if (type !== 'contains' && type !== 'requires') return
  const seen = new Set([to])
  for (const start of seen) {
    for (const child of children.get(start) ?? []) {
      check(child !== from, '包含或依赖关系不能形成循环')
      seen.add(child)
    }
  }
}

export function ontology(
  db: DatabaseSync,
  state: State,
  tenant: Catalog,
  platform: Catalog,
  audit: (operator: string, id: string) => void,
) {
  const key = (k: string) => `length(${k})=32 AND ${k} NOT GLOB '*[^0-9a-f]*'`
  const common = `id TEXT PRIMARY KEY CHECK(${key('id')}),
    revision TEXT NOT NULL CHECK(${key('revision')}),
    description TEXT NOT NULL CHECK(length(description)<=${limits.description} AND instr(description,char(0))=0)`
  db.exec(`
    CREATE TABLE IF NOT EXISTS ontology_nodes(
      ${common},
      type TEXT NOT NULL CHECK(type IN ('${manualNodeTypes.join("','")}')),
      name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND ${limits.name} AND instr(name,char(0))=0),
      nameKey TEXT NOT NULL CHECK(length(nameKey) BETWEEN 1 AND 1600),
      UNIQUE(type,nameKey)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ontology_edges(
      ${common},
      type TEXT NOT NULL CHECK(type IN ('${manualEdgeTypes.join("','")}')),
      origin TEXT NOT NULL CHECK(${key('origin')}),
      target TEXT NOT NULL CHECK(${key('target')} AND origin<>target),
      UNIQUE(type,origin,target)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS ontology_unordered ON ontology_edges(type,min(origin,target),max(origin,target)) WHERE type IN ('related','synonym');
    CREATE INDEX IF NOT EXISTS ontology_origin ON ontology_edges(origin);
    CREATE INDEX IF NOT EXISTS ontology_target ON ontology_edges(target);
    CREATE TRIGGER IF NOT EXISTS ontology_limit_nodes BEFORE INSERT ON ontology_nodes
      WHEN (SELECT count(*) FROM ontology_nodes)>=${limits.nodes} BEGIN SELECT RAISE(ABORT,'手动实体数量已达上限'); END;
    CREATE TRIGGER IF NOT EXISTS ontology_limit_edges BEFORE INSERT ON ontology_edges
      WHEN (SELECT count(*) FROM ontology_edges)>=${limits.edges} BEGIN SELECT RAISE(ABORT,'手动关系数量已达上限'); END;
    CREATE TRIGGER IF NOT EXISTS ontology_delete_node AFTER DELETE ON ontology_nodes BEGIN
      DELETE FROM ontology_edges WHERE origin=OLD.id OR target=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS ontology_delete_article AFTER DELETE ON articles BEGIN
      DELETE FROM ontology_edges WHERE origin=OLD.entityId OR target=OLD.entityId;
    END;
    CREATE TABLE IF NOT EXISTS ontology_case_tags(
      id TEXT PRIMARY KEY CHECK(${key('id')}),
      sessionId TEXT NOT NULL CHECK(length(sessionId) BETWEEN 1 AND 128),
      messageId TEXT NOT NULL CHECK(length(messageId) BETWEEN 1 AND 128),
      nodeId TEXT NOT NULL CHECK(${key('nodeId')}),
      author TEXT NOT NULL CHECK(length(author) BETWEEN 1 AND 128),
      at INTEGER NOT NULL CHECK(at>0),
      UNIQUE(sessionId,messageId,nodeId)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ontology_tag_node ON ontology_case_tags(nodeId);
    CREATE INDEX IF NOT EXISTS ontology_tag_time ON ontology_case_tags(at);
    CREATE TRIGGER IF NOT EXISTS ontology_limit_tags BEFORE INSERT ON ontology_case_tags
      WHEN (SELECT count(*) FROM ontology_case_tags)>=${limits.caseTags}
        OR (SELECT count(*) FROM ontology_case_tags WHERE sessionId=NEW.sessionId AND messageId=NEW.messageId)>=${limits.tagsPerTurn}
      BEGIN SELECT RAISE(ABORT,'案例标签数量已达上限'); END;
    CREATE TRIGGER IF NOT EXISTS ontology_delete_tags AFTER DELETE ON ontology_nodes BEGIN
      DELETE FROM ontology_case_tags WHERE nodeId=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS ontology_delete_article_tags AFTER DELETE ON articles BEGIN
      DELETE FROM ontology_case_tags WHERE nodeId=OLD.entityId;
    END;
  `)
  // Existing nodes keep their IDs, revisions, edges and case bindings. Storing
  // the rule on its owner also lets the normal graph clock invalidate lookups.
  if (
    !db
      .prepare('PRAGMA table_info(ontology_nodes)')
      .all()
      .some((c) => c.name === 'identifier')
  ) {
    db.exec(`ALTER TABLE ontology_nodes ADD COLUMN identifier TEXT CHECK(identifier IS NULL OR (
      length(identifier)<=128 AND json_valid(identifier) AND
      json_extract(identifier,'$.kind') IN ('order','product') AND
      json_type(identifier,'$.prefix') IS 'text' AND
      length(json_extract(identifier,'$.prefix')) BETWEEN 1 AND 16 AND
      json_extract(identifier,'$.prefix') GLOB '[A-Z]*' AND
      json_extract(identifier,'$.prefix') NOT GLOB '*[^A-Z0-9_-]*' AND
      json_type(identifier,'$.digits') IS 'integer' AND
      json_extract(identifier,'$.digits') BETWEEN 1 AND 16
    ) IS TRUE)`)
  }
  const nodes = db.prepare(
    'SELECT id,type,name,description,revision,identifier FROM ontology_nodes ORDER BY rowid',
  )
  const edges = db.prepare(
    'SELECT id,type,origin AS "from",target AS "to",description,revision FROM ontology_edges ORDER BY rowid',
  )
  const unlink = db.prepare('DELETE FROM ontology_edges WHERE origin=? OR target=?')
  const removeEdge = db.prepare('DELETE FROM ontology_edges WHERE id=?')
  const caseTags = db.prepare(
    'SELECT id,sessionId,messageId,nodeId,author AS "by",at FROM ontology_case_tags ORDER BY at DESC,rowid DESC',
  )
  const removeTag = db.prepare('DELETE FROM ontology_case_tags WHERE id=?')
  const removeTags = db.prepare('DELETE FROM ontology_case_tags WHERE nodeId=?')
  const expireTags = db.prepare('DELETE FROM ontology_case_tags WHERE at<?')
  const detach = (id: string) => {
    unlink.run(id, id)
    removeTags.run(id)
  }
  const allNodes = (auto: Ontology) => [
    ...auto.nodes,
    ...nodes.all().map(
      ({ identifier: raw, ...n }) =>
        ({
          ...n,
          source: 'manual',
          ...(typeof raw === 'string' && { identifier: identifier.parse(JSON.parse(raw)) }),
        }) as OntologyNode,
    ),
  ]
  // A review needs the entity directory, never the private turn bindings.
  function directory() {
    const auto = project(state, tenant, platform, true)
    return { nodes: allNodes(auto), truncated: auto.truncated }
  }
  function graph(auto: Ontology): Ontology {
    const all = allNodes(auto)
    const known = new Set(all.map((n) => n.id))
    const links = [...auto.edges]
    for (const row of edges.all()) {
      if (known.has(String(row.from)) && known.has(String(row.to)))
        links.push({ ...row, source: 'manual' } as OntologyEdge)
      // Manual links to rule keywords and inactive workspaces' former shared
      // documents must be revalidated. A truncated projection cannot prove deletion.
      else if (!auto.truncated) removeEdge.run(row.id)
    }
    expireTags.run(Date.now() - state.settings.retentionDays * 86400000)
    const tags: CaseTag[] = []
    for (const row of caseTags.all()) {
      if (known.has(String(row.nodeId))) tags.push(row as CaseTag)
      else if (!auto.truncated) removeTag.run(row.id)
    }
    return { nodes: all, edges: links, truncated: auto.truncated, ...(tags.length && { tags }) }
  }
  const router = Router()
  // Transcript annotation is local to the operator's browser. No chat text is
  // sent to the catalog, and this read never loads links, case tags or bodies.
  router.get('/mentions', (_req, res) => {
    const { nodes } = directory()
    const entries = nodes
      .filter((n) => n.source === 'manual' || (n.type === 'keyword' && n.name.length >= 2))
      .map(({ id, type, name, identifier }) => ({ id, type, name, identifier }))
    res.set('Cache-Control', 'private, no-store').json(entries)
  })
  router.get('/', (_req, res) => res.json(graph(project(state, tenant, platform))))
  // Bind to the tenant's original user turn, never to supplied text or a
  // client-generated node. A fresh random binding ID prevents stale deletes.
  const tag: import('express').RequestHandler = (req, res) => {
    const current = graph(project(state, tenant, platform))
    const adding = req.method === 'POST'
    const key = adding ? random() : id.parse(req.params.id)
    const input = adding ? tagBody.parse(req.body) : undefined
    if (input) {
      const session = state.sessions.find((s) => s.id === input.sessionId)
      check(
        session &&
          !session.demo &&
          !session.sandbox &&
          !session.simulation &&
          session.messages.some((m) => m.role === 'user' && m.id === input.messageId && !m.streaming),
        '请选择本租户的真实用户轮次',
      )
      check(
        current.nodes.some((n) => n.id === input.nodeId),
        '关联实体不存在，请刷新后重试',
      )
      const existing =
        current.tags?.filter((t) => t.sessionId === input.sessionId && t.messageId === input.messageId) ?? []
      if (existing.some((t) => t.nodeId === input.nodeId)) return res.json(current)
      check(
        existing.length < limits.tagsPerTurn && (current.tags?.length ?? 0) < limits.caseTags,
        '案例标签数量已达上限',
      )
    } else if (!current.tags?.some((t) => t.id === key)) {
      return res.status(409).json({ error: '案例标签已变更，请刷新后重试' })
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      if (input)
        db.prepare(
          'INSERT INTO ontology_case_tags(id,sessionId,messageId,nodeId,author,at) VALUES(?,?,?,?,?,?)',
        ).run(key, input.sessionId, input.messageId, input.nodeId, res.locals.user.name, Date.now())
      else removeTag.run(key)
      audit(res.locals.user.name, key)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    res.json(graph(project(state, tenant, platform)))
  }
  router.post('/tags', tag)
  router.delete('/tags/:id', tag)
  for (const group of ['nodes', 'edges'] as const) {
    const table = group === 'nodes' ? 'ontology_nodes' : 'ontology_edges'
    const lookup = db.prepare('SELECT revision FROM ' + table + ' WHERE id=?')
    const del = db.prepare('DELETE FROM ' + table + ' WHERE id=? AND revision=?')
    const count = db.prepare('SELECT count(*) AS n FROM ' + table)
    const mutate: import('express').RequestHandler = (req, res) => {
      const creating = req.method === 'POST'
      const key = creating ? random() : id.parse(req.params.id)
      const next = random()
      const auto = project(state, tenant, platform)
      // Resolve removed dependencies before checking an edit's revision.
      const current = graph(auto)
      const conflict = () => res.status(409).json({ error: '实体或关系已变更，请刷新后重试' })
      const expected = creating
        ? null
        : (req.method === 'DELETE' ? revision : revision.strip()).parse(req.body).revision
      if (!creating && lookup.get(key)?.revision !== expected) return conflict()
      if (req.method === 'DELETE') {
        if (!del.run(key, expected).changes) return conflict()
      } else if (group === 'nodes') {
        const input = creating ? node.parse(req.body) : node.extend({ revision: id }).parse(req.body)
        const { type, name, description } = input
        const nameKey = canonical(name)
        check(
          !db
            .prepare('SELECT id FROM ontology_nodes WHERE type=? AND nameKey=? AND id<>?')
            .get(type, nameKey, key),
          '同类型实体名称重复',
        )
        const encoded = input.identifier == null ? null : JSON.stringify(input.identifier)
        if (creating) {
          check(Number(count.get()!.n) < limits.nodes, '手动实体数量已达上限')
          db.prepare(
            'INSERT INTO ontology_nodes(id,revision,type,name,nameKey,description,identifier) VALUES(?,?,?,?,?,?,?)',
          ).run(key, next, type, name, nameKey, description, encoded)
        } else {
          // Older clients omit the field. Only explicit null clears a rule.
          const changed = db
            .prepare(
              `UPDATE ontology_nodes SET revision=?,type=?,name=?,nameKey=?,description=?,
            identifier=CASE WHEN ? THEN ? ELSE identifier END WHERE id=? AND revision=?`,
            )
            .run(
              next,
              type,
              name,
              nameKey,
              description,
              Number(input.identifier !== undefined),
              encoded,
              key,
              expected,
            )
          if (!changed.changes) return conflict()
        }
      } else {
        const input = creating ? edge.parse(req.body) : edge.extend({ revision: id }).parse(req.body)
        const { type, from, to, description } = input
        if (!current.nodes.some((n) => n.id === from) || !current.nodes.some((n) => n.id === to)) {
          res.status(409).json({ error: '关联实体不存在，请刷新后重试' })
          return
        }
        validateEdge(
          current.edges.filter((e) => e.id !== key),
          input,
        )
        if (creating) {
          check(Number(count.get()!.n) < limits.edges, '手动关系数量已达上限')
          db.prepare(
            'INSERT INTO ontology_edges(id,revision,type,origin,target,description) VALUES(?,?,?,?,?,?)',
          ).run(key, next, type, from, to, description)
        } else {
          const changed = db
            .prepare(
              'UPDATE ontology_edges SET revision=?,type=?,origin=?,target=?,description=? WHERE id=? AND revision=?',
            )
            .run(next, type, from, to, description, key, expected)
          if (!changed.changes) return conflict()
        }
      }
      audit(res.locals.user.name, key)
      res.json(graph(auto))
    }
    router.post('/' + group, mutate)
    router.put('/' + group + '/:id', mutate)
    router.delete('/' + group + '/:id', mutate)
  }
  return { router, detach, directory }
}
