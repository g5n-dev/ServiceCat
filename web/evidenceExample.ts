import { info, measureRuns } from '../evidenceMetrics'
import type { EvidenceRun, EvidenceReport } from '../evidence'

// Local, read-only walkthrough. No writes, requests to models or live samples.
export function exampleReport(): EvidenceReport {
  const cases = [
    ['查订单发货时间', '订单查询', '1,2'],
    ['帮我改收货地址', '修改地址', '1,3'],
    ['这件可以退吗', '退货', '2,1'],
    ['我要开电子发票', '发票', '3,1'],
    ['找人工客服', '转人工', '0'],
    ['查一下包裹', '物流', '1,1'],
  ]
  function make(id: string, b: boolean): EvidenceRun {
    return {
      id,
      run: id,
      revision: id,
      at: 0,
      custom: [],
      samples: cases.map(([reference, expectedIntent, expectedIvrPath], i) => {
        const miss = b ? i === 1 : i === 2 || i === 4
        const expectedInterrupt = i % 2 === 0
        return {
          id: id + i,
          sources: ['CSV', 'JSONL'],
          data: {
            sampleId: 'SC-00' + (i + 1),
            reference,
            transcript: miss ? reference.slice(1) : reference,
            expectedIntent,
            intent: miss ? '咨询' : expectedIntent,
            expectedIvrPath,
            ivrPath: !b && i === 2 ? '2,2' : expectedIvrPath,
            ivrStartMs: 0,
            ivrEndMs: (b ? 1220 : 1440) + i * 73,
            userEndMs: 4100,
            asrFinalMs: 4100 + (b ? 160 : 220) + i * 18,
            playStartMs: 4100 + (b ? 680 : 823) + i * 30,
            expectedInterrupt,
            interrupted: !b && i === 2 ? false : expectedInterrupt,
            success: !miss,
          },
        }
      }),
    }
  }
  const a = make('A', false),
    b = make('B', true)
  const matches = a.samples.map((s, i) => ({ a: s.id, b: b.samples[i].id, reason: 'sampleId' }))
  return {
    run: info(a),
    other: info(b),
    a: a.samples,
    b: b.samples,
    matches,
    metrics: measureRuns(a, b, matches),
    advice: [],
  }
}
