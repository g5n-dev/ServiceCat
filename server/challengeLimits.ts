import type { DatabaseSync } from 'node:sqlite'
import {
  dispatchLimit,
  issueOptions,
  reviewLimits,
  type ChallengeCapacity,
  type Dispatch,
} from '../challenges.ts'

const messages = {
  missions: '挑战数量已达上限，无法继续分发',
  questions: '评测题目数量将超过上限，请减少分发数量',
  bytes: '评测快照容量将超过上限，请减少分发数量',
  duplicate: '相同轮次已分发给相同评审，请先完成或终止原挑战',
  batch: '所选轮次内容过长，请减少分发数量',
}
const batchBytes = 4 * 1024 * 1024
const totalBytes = 'SELECT coalesce(sum(octet_length(body)),0) FROM questions INDEXED BY review_sizes'
// A non-unique expression index keeps older documents readable, even if their
// source is missing or duplicated. Only new writes have to pass the guards.
function source(body: string) {
  return `CASE WHEN json_valid(${body}) THEN json_extract(${body},'$.sessionId') || '/' || json_extract(${body},'$.messageId') END`
}
function uuid(value: string) {
  const hex = `replace(${value},'-','')`
  return `(typeof(${value})='text' AND instr(${value},char(0))=0
    AND ${value} GLOB '????????-????-????-????-????????????'
    AND length(${hex})=32 AND ${hex} NOT GLOB '*[^a-fA-F0-9]*')`
}
function ref(value: string) {
  return `(typeof(${value})='text' AND instr(${value},char(0))=0
    AND length(${value}) BETWEEN 1 AND 128 AND ${value} NOT GLOB '*[^a-zA-Z0-9_.:-]*')`
}
function vote(value: string, owner?: string) {
  const by = `json_extract(${value},'$.by')`
  const verdict = `json_extract(${value},'$.verdict')`
  const issues = Object.keys(issueOptions)
    .map((s) => "'" + s + "'")
    .join(',')
  return `(${value} IS NULL OR (
    typeof(${value})='text' AND octet_length(${value})<=2048 AND json_valid(${value}) AND json_type(${value})='object'
    AND NOT EXISTS (SELECT 1 FROM json_each(${value}) WHERE key NOT IN ('by','at','verdict','note','issue','activeMs'${owner ? '' : ",'origin'"}))
    AND NOT EXISTS (SELECT 1 FROM json_each(${value}) GROUP BY key HAVING count(*)>1)
    AND ${uuid(by)} ${owner ? 'AND ' + by + '=' + owner : ''}
    AND json_type(${value},'$.at')='integer' AND json_extract(${value},'$.at')>0
    AND ${verdict} IN ('pass','fail'${owner ? ",'unsure'" : ''})
    AND CASE WHEN ${verdict}='fail' THEN json_extract(${value},'$.issue') IN (${issues})
      ELSE json_type(${value},'$.issue') IS NULL END
    AND (json_type(${value},'$.note') IS NULL OR (json_type(${value},'$.note')='text'
      AND instr(json_extract(${value},'$.note'),char(0))=0 AND length(json_extract(${value},'$.note'))<=300))
    AND (json_type(${value},'$.activeMs') IS NULL OR (json_type(${value},'$.activeMs')='integer'
      AND json_extract(${value},'$.activeMs') BETWEEN 1 AND 3600000))))`
}

// Triggers only use built-in SQLite functions. No backfill, quota counter or
// separate history ledger is required. SQL NULL must never count as success.
function install(db: DatabaseSync) {
  const guard = (condition: string, reason: string) =>
    `SELECT CASE WHEN (${condition}) IS NOT TRUE THEN RAISE(ABORT,'${reason}') END;`
  const question = `NEW.body`
  const ballot = vote('NEW.vote', 'NEW.owner')
  const open = `EXISTS (SELECT 1 FROM questions q JOIN missions m ON m.id=q.missionId
    WHERE q.id=NEW.itemId AND m.closed=0 AND q.result IS NULL AND q.disputed=0
      AND typeof(NEW.slot)='integer' AND NEW.slot>=0 AND NEW.slot<m.copies)`
  db.exec(`
    CREATE INDEX IF NOT EXISTS review_sizes ON questions(octet_length(body));
    CREATE INDEX IF NOT EXISTS review_source ON questions(${source('body')},missionId);
    CREATE TRIGGER IF NOT EXISTS review_mission_create BEFORE INSERT ON missions BEGIN
      ${guard(`(SELECT count(*) FROM missions)<${reviewLimits.missions}`, messages.missions)}
      ${guard(
        `${uuid('NEW.id')} AND ${uuid('NEW.creator')} AND ${uuid('NEW.requestId')}
        AND typeof(NEW.createdAt)='integer' AND NEW.createdAt>0 AND NEW.closed IN (0,1)
        AND typeof(NEW.title)='text' AND length(trim(NEW.title,char(9,10,13,32)))>0
        AND length(NEW.title)<=80 AND instr(NEW.title,char(0))=0
        AND typeof(NEW.digest)='text' AND octet_length(NEW.digest)=64
        AND instr(NEW.digest,char(0))=0 AND NEW.digest NOT GLOB '*[^a-f0-9]*'`,
        '挑战信息无效',
      )}
    END;
    CREATE TRIGGER IF NOT EXISTS review_mission_close BEFORE UPDATE ON missions BEGIN
      ${guard(
        `NEW.id IS OLD.id AND NEW.creator IS OLD.creator AND NEW.requestId IS OLD.requestId
        AND NEW.digest IS OLD.digest AND NEW.title IS OLD.title AND NEW.createdAt IS OLD.createdAt
        AND NEW.copies IS OLD.copies AND NEW.closed=1`,
        '挑战信息不可修改',
      )}
    END;
    CREATE TRIGGER IF NOT EXISTS review_question_create BEFORE INSERT ON questions BEGIN
      ${guard(`(SELECT count(*) FROM questions)<${reviewLimits.questions}`, messages.questions)}
      ${guard(`octet_length(NEW.body)+(${totalBytes})<=${reviewLimits.bytes}`, messages.bytes)}
      ${guard(
        `typeof(NEW.position)='integer' AND NEW.position BETWEEN 0 AND ${dispatchLimit - 1}
        AND EXISTS (SELECT 1 FROM missions WHERE id=NEW.missionId AND closed=0)
        AND NEW.result IS NULL AND NEW.disputed=0 AND ${uuid('NEW.id')}
        AND typeof(NEW.body)='text' AND json_valid(NEW.body)`,
        '题目来源无效',
      )}
      ${guard(
        `json_extract(NEW.body,'$.id')=NEW.id
        AND ${ref("json_extract(NEW.body,'$.sessionId')")} AND ${ref("json_extract(NEW.body,'$.messageId')")}
        AND json_type(NEW.body,'$.ordinal')='integer' AND json_extract(NEW.body,'$.ordinal')>0
        AND json_extract(NEW.body,'$.input.id')=json_extract(NEW.body,'$.messageId')
        AND json_extract(NEW.body,'$.input.role')='user'
        AND json_type(NEW.body,'$.input.text')='text' AND length(json_extract(NEW.body,'$.input.text'))<=12000
        AND (length(trim(json_extract(NEW.body,'$.input.text')))>0 OR json_array_length(NEW.body,'$.input.attachments')>0)
        AND json_type(NEW.body,'$.responses')='array' AND json_type(NEW.body,'$.intents')='array'`,
        '题目快照无效',
      )}
      ${guard(`NOT EXISTS (SELECT 1 FROM questions WHERE missionId=NEW.missionId AND ${source('body')}=${source(question)})`, '同一轮次不能重复分发')}
      ${guard(`octet_length(NEW.body)+(SELECT coalesce(sum(octet_length(body)),0) FROM questions WHERE missionId=NEW.missionId)<=${batchBytes}`, messages.batch)}
    END;
    CREATE TRIGGER IF NOT EXISTS review_question_finish BEFORE UPDATE ON questions BEGIN
      ${guard(
        `NEW.id IS OLD.id AND NEW.body IS OLD.body AND NEW.position IS OLD.position
        AND NEW.missionId IS OLD.missionId AND OLD.result IS NULL
        AND ((NEW.disputed=1 AND NEW.result IS NULL AND OLD.disputed=0) OR (NEW.disputed=0 AND NEW.result IS NOT NULL))
        AND (SELECT copies FROM missions WHERE id=NEW.missionId AND closed=0)
          =(SELECT count(vote) FROM assignments WHERE itemId=NEW.id)
        AND ${vote('NEW.result')}
        AND (NEW.result IS NULL OR (OLD.disputed=1 AND json_extract(NEW.result,'$.origin')='manual')
          OR (OLD.disputed=0 AND EXISTS (SELECT 1 FROM assignments WHERE itemId=NEW.id AND vote=NEW.result)))`,
        '题目尚未完成或裁决无效',
      )}
    END;
    CREATE TRIGGER IF NOT EXISTS review_seat_create BEFORE INSERT ON assignments BEGIN
      ${guard(`${uuid('NEW.owner')} AND ${open} AND ${ballot}`, '评审席位或投票无效')}
    END;
    CREATE TRIGGER IF NOT EXISTS review_seat_submit BEFORE UPDATE ON assignments BEGIN
      ${guard(
        `NEW.itemId IS OLD.itemId AND NEW.slot IS OLD.slot AND OLD.vote IS NULL
        AND (NEW.owner IS OLD.owner OR NEW.vote IS NULL)
        AND ${uuid('NEW.owner')} AND ${open} AND ${ballot}`,
        '评审席位或投票无效',
      )}
    END;
  `)
}

function conflict(message: string): never {
  throw Object.assign(new Error(message), { status: 409 })
}

export function challengeLimits(db: DatabaseSync) {
  install(db)
  const usage = db.prepare(`SELECT (SELECT count(*) FROM missions) AS missions,
    (SELECT count(*) FROM questions) AS questions, (${totalBytes}) AS bytes`)
  function capacity(): ChallengeCapacity {
    return usage.get() as ChallengeCapacity
  }
  // Compare actual per-turn assignees after any transfers. A different input
  // order is harmless if it leads to the same assignments. Completed work may
  // be reviewed again, even if the old mission was never explicitly closed.
  const duplicate = db.prepare(`SELECT m.id FROM questions q INDEXED BY review_source
    CROSS JOIN missions m ON m.id=q.missionId JOIN assignments a ON a.itemId=q.id
    WHERE m.closed=0 AND m.copies=?
      AND ${source('q.body')} IN (SELECT value FROM json_each(?))
      AND ${source('q.body')} || '/' || a.owner IN (SELECT value FROM json_each(?))
    GROUP BY m.id HAVING count(*)=? AND count(q.result)<count(*)
      AND (SELECT count(*) FROM questions WHERE missionId=m.id)=? LIMIT 1`)
  function check(rounds: { id: string; body: string }[], input: Dispatch) {
    const { missions, questions, bytes } = capacity()
    const size = rounds.reduce((n, round) => n + Buffer.byteLength(round.body), 0)
    if (missions >= reviewLimits.missions) conflict(messages.missions)
    if (questions + rounds.length > reviewLimits.questions) conflict(messages.questions)
    if (bytes + size > reviewLimits.bytes) conflict(messages.bytes)
    if (size > batchBytes) conflict(messages.batch)
    const { turns, assignees, copies } = input
    const sources = turns.map(({ sessionId, messageId }) => sessionId + '/' + messageId)
    const pairs = sources.flatMap((key, i) =>
      Array.from(
        { length: copies },
        (_, slot) => key + '/' + assignees[(i * copies + slot) % assignees.length],
      ),
    )
    if (duplicate.get(copies, JSON.stringify(sources), JSON.stringify(pairs), pairs.length, turns.length))
      conflict(messages.duplicate)
  }
  return { capacity, check }
}
