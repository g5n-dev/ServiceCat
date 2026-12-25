import { minimumRecognitionConfidence } from './recognition.ts'

export type Clarification = {
  minConfidence: number
  mergeReads: boolean
  low: string
  conflict: string
  choice: string
  collision: string
  slots: string
  competing: string
}

export const defaultClarification: Clarification = {
  minConfidence: minimumRecognitionConfidence,
  mergeReads: true,
  low: '刚才没有听清，请再说一次您要办理的业务和相关信息。',
  conflict: '刚才听到了不同的说法，请再明确一下要办的业务和对应的单号或信息。',
  choice: '请明确选择一项业务，或说明是否需要分别办理。',
  collision: '同一说法对应多项业务，请具体说明想办理哪一项。',
  slots: '请一次只提供一个订单号或收货地址。',
  competing: '检测到多个变更请求，请先确认需要办理哪一项。',
}
