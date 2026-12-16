import { drive, type Batch } from './bench-drive.ts'

// The parent owns the disposable service. Never outlive the parent.
process.on('disconnect', () => process.exit(0))
process.on('message', async (batch: Batch) => {
  process.send!(await drive(batch))
})
