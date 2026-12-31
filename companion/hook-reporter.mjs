/**
 * Ultra-fast, zero-dependency Antigravity Lifecycle Hook reporter.
 *
 * Maps events to the smooth companion state machine:
 *   - SessionStart: greet (peace once at left, then rest)
 *   - PreInvocation / PreToolUse / PostToolUse: working (walk left->center, type)
 *   - Stop (completed): returnRest (stand up -> patrolBack -> rest -> peace -> rest loop)
 *   - Stop (canceled/error): rest (loop on left)
 */
import {mkdirSync, renameSync, writeFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const chunks = []
process.stdin.on('data', c => chunks.push(c))
process.stdin.on('end', () => {
  try {
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    const payload = raw ? JSON.parse(raw) : {}
    const event = payload.hookEventName || ''

    let state = null
    if (event === 'SessionStart') {
      state = 'greet'
    } else if (event === 'PreInvocation' || event === 'PreToolUse' || event === 'PostToolUse') {
      state = 'working'
    } else if (event === 'Stop') {
      const canceled = payload.terminationReason === 'USER_CANCELED' || Boolean(payload.error)
      state = canceled ? 'rest' : 'returnRest'
    }

    if (state) {
      const dataDir = process.env.PLUGIN_DATA || path.join(os.tmpdir(), 'gemini-starlight-companion')
      mkdirSync(dataDir, {recursive: true})
      const target = path.join(dataDir, 'state.json')
      const tmp = `${target}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({state, event, updatedAt: Date.now()}), 'utf8')
      renameSync(tmp, target)
    }
  } catch {
    // Always fail open — never interrupt the agent loop
  }
  process.stdout.write('{}')
})
