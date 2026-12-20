#!/usr/bin/env bun
import { runWorkbench } from './index.js'

try {
  await runWorkbench(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
