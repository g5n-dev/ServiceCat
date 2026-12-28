import base from './playwright.config'

// Documentation capture is deliberately excluded from the normal gate. It uses
// the same disposable server and final dist build, but also records video.
export default {
  ...base,
  testMatch: 'harness-media.spec.ts',
  testIgnore: [],
  use: { ...base.use, video: 'on' },
}
