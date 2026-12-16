import { audit, sources } from './architecture.ts'

const report = await audit(sources(process.cwd()))
console.log(JSON.stringify(report, null, 2))
if (report.violations.length || report.cyclesIncludingTypesAndWorkers.length) process.exitCode = 1
