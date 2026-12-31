/**
 * Gemini Starlight v2.0 HD Companion Engine
 *
 * Renders full-resolution 222x222px WebP sprite sheets on a HiDPI canvas
 * alongside the 60fps procedural vector Star Spirit SVG rig.
 *
 * Driven by:
 *   - Tauri host events (`pet://state`, `pet://config`, `pet://opacity`)
 *   - Standalone browser preview (`?preview=1` with interactive state buttons)
 */
import {SPIRIT_DEFS, patrolSpiritPose, reactiveSpiritPose, renderSpiritGroup} from './spirit-rig.js'

const STAGE_W = 840
const STAGE_H = 210
const RAIL_Y = 198
const LOGICAL_CELL = 148
const LEFT_X = 64
const MID_X = 420

const params = new URLSearchParams(location.search)
const IS_PREVIEW = params.get('preview') === '1'
if (IS_PREVIEW) document.body.classList.add('preview-mode')

function resolveAssetsBase() {
  const fromQuery = params.get('assets')
  if (fromQuery) return fromQuery
  if (window.__TAURI__) {
    // Tauri v2 maps custom URI schemes to http://<scheme>.localhost on Windows WebView2
    // and <scheme>://localhost on macOS/Linux.
    const isWin = /Windows/i.test(navigator.userAgent)
    return isWin ? 'http://petassets.localhost' : 'petassets://localhost'
  }
  return '../../assets/pet-hd'
}
const ASSETS_BASE = resolveAssetsBase()

const stageWrap = document.getElementById('stage-wrap')
const spiritSvg = document.getElementById('spirit-layer')
const catCanvas = document.getElementById('cat-canvas')
const ctx = catCanvas.getContext('2d')
const statusEl = document.getElementById('preview-status')

spiritSvg.setAttribute('viewBox', `0 0 ${STAGE_W} ${STAGE_H}`)
spiritSvg.style.overflow = 'visible'
spiritSvg.innerHTML = `${SPIRIT_DEFS}<g id="spirit-root"></g>`
const spiritRoot = spiritSvg.querySelector('#spirit-root')

function computeDynamicLeftX() {
  const cw = catCanvas.width
  const ch = catCanvas.height
  if (cw < 10 || ch < 10) return LEFT_X
  const fit = Math.min(cw / STAGE_W, ch / STAGE_H)
  const effScale = fit * state.scale
  if (effScale <= 0) return LEFT_X
  const offsetX = (cw - STAGE_W * effScale) / 2
  // Keep cat flush near the actual left edge of the composer window regardless of scale
  return Math.round(Math.min(LEFT_X, Math.max(-360, -offsetX / effScale + 58)))
}

let manifest = null
const images = {}

// Live engine state
const state = {
  mode: 'patrol',        // 'patrol' | 'working' | 'returnRest' | 'celebrate' | 'greet' | 'rest'
  subPhase: 'loop',      // working: walkTo->enter->loop->exit | returnRest: walkBack->restOnce->peaceOnce->restLoop
  pendingMode: null,
  theme: 'dark',         // 'dark' | 'light'
  scale: 1.0,
  currentX: LEFT_X,      // live horizontal position on stage (out of 840)
  walkStartX: LEFT_X,
  walkTargetX: LEFT_X,
  walkDurMs: 2200,
  anchorX: MID_X,        // working x on stage (center of stage/composer)
  patrolMs: 0,
  clipMs: 0,
  stateElapsedMs: 0,
  lastActivityAt: performance.now(),
  manualLock: IS_PREVIEW,
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`Failed to load ${url}`))
    img.src = url
  })
}

// Build complete zero-dropped-frame 21.6s patrol timeline from manifest
function buildPatrolTimeline(m) {
  const events = []
  let ms = 0
  const push = (dur, x, translateY, sheet, tile, face = null) => {
    events.push({start: ms, end: ms + dur, dur, x, translateY, sheet, tile, face})
    ms += dur
  }

  // Scene 1: out (0..3960ms)
  for (const f of m.clips.patrolOut) {
    const x = 220 + f.x
    if (f.walk !== undefined) {
      const col = f.walk % 16, row = Math.floor(f.walk / 16)
      push(f.ms, x, 0, 'walkPoses', col, {col, row})
    } else {
      push(f.ms, x, 0, 'turn', f.tile)
    }
  }
  // Scene 2: typing (3960..10800ms)
  const tDurs = m.clips.typing.patrolDurs
  for (let k = 0; k < tDurs.length; k++) {
    push(tDurs[k], 620, 0, 'typing', k)
  }
  for (const f of m.clips.patrolRise) {
    push(f.ms, 620 + f.x, 0, 'turn', f.tile)
  }
  // Scene 3: celebrate (10800..12960ms)
  for (let i = 0; i < m.clips.celebrate.length; i++) {
    const f = m.clips.celebrate[i]
    push(f.ms, 620, f.translateY, 'celebrate', i)
  }
  // Scene 4: non-mirrored left return (12960..16920ms)
  for (const f of m.clips.patrolBack) {
    push(f.ms, 620 + f.x, 0, 'turn', f.tile)
  }
  // Scene 5: rest (16920..19440ms)
  for (let i = 0; i < m.clips.rest.length; i++) {
    const f = m.clips.rest[i]
    push(f.ms, 220, f.translateY, 'rest', i)
  }
  // Scene 6: peace (19440..21600ms)
  for (let i = 0; i < m.clips.peace.length; i++) {
    const f = m.clips.peace[i]
    push(f.ms, 220, f.translateY, 'peace', i)
  }
  return {events, totalMs: ms}
}

let patrolTimeline = null
let walkOutTimeline = null
let walkBackTimeline = null

function buildWalkTimeline(frames, isBack) {
  const events = []
  let ms = 0
  for (const f of frames) {
    const dur = f.ms
    const prog = Math.min(1, Math.max(0, (isBack ? -f.x : f.x) / 400))
    if (!isBack && f.walk !== undefined) {
      const col = f.walk % 16, row = Math.floor(f.walk / 16)
      events.push({start: ms, end: ms + dur, dur, prog, sheet: 'walkPoses', tile: col, face: {col, row}})
    } else {
      events.push({start: ms, end: ms + dur, dur, prog, sheet: 'turn', tile: f.tile, face: null})
    }
    ms += dur
  }
  return {events, totalMs: ms}
}

function sampleWalkTimeline(tl, ms, durMs, startX, targetX) {
  const u = Math.min(1, Math.max(0, ms / Math.max(1, durMs)))
  const t = Math.min(tl.totalMs - 1, u * tl.totalMs)
  const evs = tl.events
  let lo = 0, hi = evs.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (evs[mid].end <= t) lo = mid + 1
    else hi = mid
  }
  const cur = evs[lo]
  const next = evs[Math.min(evs.length - 1, lo + 1)]
  const frac = cur.dur > 0 ? Math.min(1, Math.max(0, (t - cur.start) / cur.dur)) : 0
  const prog = cur.prog + (next.prog - cur.prog) * frac
  return {
    sheet: cur.sheet,
    tile: cur.tile,
    face: cur.face,
    x: startX + (targetX - startX) * prog,
    translateY: 0,
    done: ms >= durMs,
  }
}

function beginWalk(nextMode, targetX, walkPhase) {
  state.mode = nextMode
  state.pendingMode = null
  state.clipMs = 0
  state.stateElapsedMs = 0
  state.walkStartX = state.currentX
  state.walkTargetX = targetX
  const dist = Math.abs(targetX - state.currentX)
  state.walkDurMs = Math.round(3960 * Math.min(1, Math.max(0.55, dist / 360)))
  state.subPhase = walkPhase
}

function enterModeNow(nextMode) {
  state.pendingMode = null
  state.clipMs = 0
  state.stateElapsedMs = 0
  if (nextMode === 'working') {
    if (state.mode === 'returnRest' && state.subPhase === 'sleepLoop') {
      state.mode = 'working'
      state.subPhase = 'wakeUp'
      state.clipMs = 0
      state.stateElapsedMs = 0
    } else if (state.currentX < MID_X - 12) {
      beginWalk('working', MID_X, 'walkTo')
    } else if (state.currentX > MID_X + 12) {
      state.mode = 'working'
      state.subPhase = 'enter'
    } else {
      state.mode = 'working'
      state.subPhase = 'enter'
    }
  } else if (nextMode === 'returnRest') {
    const lx = computeDynamicLeftX()
    if (state.currentX > lx + 12) {
      state.mode = 'returnRest'
      state.subPhase = 'celebrateOnce'
    } else {
      state.mode = 'returnRest'
      state.subPhase = 'peaceOnce'
    }
  } else if (nextMode === 'rest') {
    const lx = computeDynamicLeftX()
    if (state.currentX > lx + 12 && !state.manualLock) {
      beginWalk('returnRest', lx, 'walkBack')
    } else {
      state.mode = 'returnRest'
      state.subPhase = 'sleepLoop'
    }
  } else {
    state.mode = nextMode
    state.subPhase = 'loop'
  }
  updateHudButtons()
}

function samplePatrol(ms) {
  const t = ((ms % patrolTimeline.totalMs) + patrolTimeline.totalMs) % patrolTimeline.totalMs
  const evs = patrolTimeline.events
  // Binary search active frame
  let lo = 0, hi = evs.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (evs[mid].end <= t) lo = mid + 1
    else hi = mid
  }
  const cur = evs[lo]
  const next = evs[(lo + 1) % evs.length]
  const frac = cur.dur > 0 ? Math.min(1, Math.max(0, (t - cur.start) / cur.dur)) : 0
  const x = cur.x + (next.x - cur.x) * frac
  const y = cur.translateY + (next.translateY - cur.translateY) * frac
  return {sheet: cur.sheet, tile: cur.tile, face: cur.face, x, translateY: y}
}

function sampleClip(frames, ms, loop = false) {
  const total = frames.reduce((s, f) => s + (typeof f === 'number' ? f : f.ms), 0)
  let t = loop ? (ms % total) : Math.min(ms, total - 1)
  let acc = 0
  for (let i = 0; i < frames.length; i++) {
    const dur = typeof frames[i] === 'number' ? frames[i] : frames[i].ms
    if (t < acc + dur || i === frames.length - 1) {
      return {
        index: i,
        translateY: typeof frames[i] === 'number' ? 0 : (frames[i].translateY || 0),
        done: !loop && ms >= total,
      }
    }
    acc += dur
  }
  return {index: 0, translateY: 0, done: true}
}

export function setPetMode(nextMode, {manual = false} = {}) {
  if (manual) state.manualLock = true
  state.lastActivityAt = performance.now()

  if (nextMode === state.mode && !state.pendingMode) return

  // Graceful sit/stand transitions around `working`
  if (state.mode === 'working' && (state.subPhase === 'loop' || state.subPhase === 'enter') && nextMode !== 'working') {
    state.subPhase = 'exit'
    state.pendingMode = nextMode
    state.clipMs = 0
    return
  }

  enterModeNow(nextMode)
}

function updateHudButtons() {
  if (!IS_PREVIEW) return
  for (const btn of document.querySelectorAll('#preview-hud button[data-state]')) {
    btn.classList.toggle('active', btn.dataset.state === state.mode)
  }
}

function resizeCanvas() {
  const dpr = Math.min(window.devicePixelRatio || 1, 3)
  const rect = catCanvas.getBoundingClientRect()
  const w = Math.max(1, Math.round(rect.width * dpr))
  const h = Math.max(1, Math.round(rect.height * dpr))
  if (catCanvas.width !== w || catCanvas.height !== h) {
    catCanvas.width = w
    catCanvas.height = h
  }
}

function drawSprite(sheetName, tileIdx, x, y, drawSize) {
  const meta = manifest.sheets[sheetName]
  const img = images[sheetName]
  if (!meta || !img) return
  const col = tileIdx % meta.cols
  const row = Math.floor(tileIdx / meta.cols)
  ctx.drawImage(
    img,
    col * meta.cellW, row * meta.cellH, meta.cellW, meta.cellH,
    x, y, drawSize, drawSize
  )
}

function drawWalkFace(face, catLeft, catTop, drawSize) {
  if (!face) return
  const meta = manifest.sheets.walkFeatures
  const img = images.walkFeatures
  const fr = manifest.faceRect
  const ratio = drawSize / LOGICAL_CELL
  ctx.drawImage(
    img,
    face.col * meta.cellW, face.row * meta.cellH, meta.cellW, meta.cellH,
    catLeft + fr.x * ratio, catTop + fr.y * ratio, fr.w * ratio, fr.h * ratio
  )
}

function drawFloorGlow(centerX, lift) {
  const isLight = state.theme === 'light'
  const r = (isLight ? 72 : 84) * (1 - 0.15 * lift)
  const g = ctx.createRadialGradient(centerX, RAIL_Y - 2, 4, centerX, RAIL_Y - 2, r)
  if (isLight) {
    g.addColorStop(0, `rgba(139, 124, 246, ${(0.22 - 0.08 * lift).toFixed(3)})`)
    g.addColorStop(1, 'rgba(139, 124, 246, 0)')
  } else {
    g.addColorStop(0, `rgba(155, 140, 255, ${(0.34 - 0.14 * lift).toFixed(3)})`)
    g.addColorStop(1, 'rgba(155, 140, 255, 0)')
  }
  ctx.save()
  ctx.translate(centerX, RAIL_Y - 2)
  ctx.scale(1, 0.18)
  ctx.fillStyle = g
  ctx.beginPath()
  ctx.arc(0, 0, r, 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()
}

function drawSleepZzz(centerX, nowSec) {
  const isLight = state.theme === 'light'
  const items = [
    {phase: 0.0, size: 10, dx: 24, dy0: -92},
    {phase: 0.33, size: 13, dx: 34, dy0: -98},
    {phase: 0.66, size: 16, dx: 44, dy0: -104},
  ]
  ctx.save()
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  for (const it of items) {
    const u = ((nowSec * 0.42) + it.phase) % 1
    const alpha = Math.sin(u * Math.PI) * (isLight ? 0.85 : 0.92)
    const x = centerX + it.dx + Math.sin(u * Math.PI * 2) * 5 + u * 10
    const y = RAIL_Y + it.dy0 - u * 44
    const sz = it.size * (0.85 + u * 0.25)
    ctx.font = `700 ${sz.toFixed(1)}px system-ui, -apple-system, Segoe UI, sans-serif`
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha))
    ctx.lineWidth = 3
    ctx.strokeStyle = isLight ? 'rgba(255, 255, 255, 0.9)' : 'rgba(15, 18, 38, 0.85)'
    ctx.strokeText('z', x, y)
    ctx.fillStyle = isLight ? '#6d5ce7' : '#d8c8ff'
    ctx.fillText('z', x, y)
  }
  ctx.restore()
}

const SLEEP_DROP_Y = 8

let lastNow = performance.now()
function frame(now) {
  requestAnimationFrame(frame)
  if (!manifest) return

  const dt = Math.min(64, Math.max(0, now - lastNow))
  lastNow = now
  state.clipMs += dt
  state.stateElapsedMs += dt

  resizeCanvas()
  const leftX = computeDynamicLeftX()

  let catPose = null
  let spiritPose = null

  if (state.mode === 'patrol') {
    state.patrolMs = (state.patrolMs + dt) % patrolTimeline.totalMs
    catPose = samplePatrol(state.patrolMs)
    spiritPose = patrolSpiritPose(state.patrolMs)
  } else if (state.mode === 'working') {
    const tClip = manifest.clips.typing
    if (state.subPhase === 'wakeUp') {
      const u = Math.min(1, state.clipMs / 380)
      const ease = 0.5 - 0.5 * Math.cos(Math.PI * u)
      const hop = -Math.sin(u * Math.PI) * 14
      const sx = 1 - Math.sin(u * Math.PI) * 0.04
      const sy = 1 + Math.sin(u * Math.PI) * 0.06
      catPose = {
        sheet: images.sleep ? 'sleep' : 'rest',
        tile: 0,
        face: null,
        x: state.currentX,
        translateY: hop + (images.sleep ? SLEEP_DROP_Y * (1 - ease) : 0),
        sx,
        sy,
        alpha: images.sleep ? Math.max(0, 1 - ease * 1.15) : 1,
        blendTo: images.sleep ? {
          sheet: 'rest',
          tile: 0,
          alpha: ease,
          translateY: hop * 0.6 + (1 - ease) * 6,
          sx: 1 + (1 - ease) * 0.03,
          sy: 1 - (1 - ease) * 0.05,
        } : null,
      }
      spiritPose = reactiveSpiritPose({
        tSec: now / 1000,
        mode: 'greet',
        anchorX: state.currentX,
        stateElapsedSec: u * 0.35,
        leftX,
      })
      if (u >= 1) {
        beginWalk('working', MID_X, 'walkTo')
      }
    } else if (state.subPhase === 'walkTo') {
      const s = sampleWalkTimeline(walkOutTimeline, state.clipMs, state.walkDurMs, state.walkStartX, state.walkTargetX)
      catPose = {sheet: s.sheet, tile: s.tile, face: s.face, x: s.x, translateY: 0}
      spiritPose = reactiveSpiritPose({
        tSec: now / 1000,
        mode: 'walking',
        anchorX: s.x,
        stateElapsedSec: state.stateElapsedMs / 1000,
        walkDir: 1,
        leftX,
      })
      if (s.done) {
        state.currentX = state.walkTargetX
        state.subPhase = 'enter'
        state.clipMs = 0
      }
    } else if (state.subPhase === 'enter') {
      const enterDurs = tClip.nativeDurs.slice(0, tClip.enterEnd)
      const s = sampleClip(enterDurs, state.clipMs, false)
      catPose = {sheet: 'typing', tile: s.index, face: null, x: MID_X, translateY: 0}
      if (s.done) {
        state.subPhase = 'loop'
        state.clipMs = 0
      }
    } else if (state.subPhase === 'loop') {
      const loopDurs = tClip.nativeDurs.slice(tClip.loopStart, tClip.loopEnd)
      const s = sampleClip(loopDurs, state.clipMs, true)
      catPose = {sheet: 'typing', tile: tClip.loopStart + s.index, face: null, x: MID_X, translateY: 0}
    } else if (state.subPhase === 'exit') {
      const exitDurs = tClip.nativeDurs.slice(tClip.loopEnd)
      const s = sampleClip(exitDurs, state.clipMs, false)
      catPose = {sheet: 'typing', tile: tClip.loopEnd + s.index, face: null, x: state.currentX, translateY: 0}
      if (s.done) {
        const next = state.pendingMode || 'returnRest'
        enterModeNow(next)
      }
    }
    if (!spiritPose) {
      spiritPose = reactiveSpiritPose({
        tSec: now / 1000,
        mode: 'working',
        anchorX: catPose.x,
        stateElapsedSec: state.stateElapsedMs / 1000,
      })
    }
  } else if (state.mode === 'returnRest') {
    if (state.subPhase === 'celebrateOnce') {
      const s = sampleClip(manifest.clips.celebrate, state.clipMs, false)
      catPose = {sheet: 'celebrate', tile: s.index, face: null, x: state.currentX, translateY: s.translateY}
      spiritPose = reactiveSpiritPose({
        tSec: now / 1000,
        mode: 'celebrate',
        anchorX: state.currentX,
        stateElapsedSec: state.stateElapsedMs / 1000,
        leftX,
      })
      if (s.done) {
        beginWalk('returnRest', leftX, 'walkBack')
      }
    } else if (state.subPhase === 'walkBack') {
      const s = sampleWalkTimeline(walkBackTimeline, state.clipMs, state.walkDurMs, state.walkStartX, state.walkTargetX)
      catPose = {sheet: s.sheet, tile: s.tile, face: s.face, x: s.x, translateY: 0}
      spiritPose = reactiveSpiritPose({
        tSec: now / 1000,
        mode: 'walking',
        anchorX: s.x,
        stateElapsedSec: state.stateElapsedMs / 1000,
        walkDir: -1,
        leftX,
      })
      if (s.done) {
        state.currentX = state.walkTargetX
        state.subPhase = 'peaceOnce'
        state.clipMs = 0
        state.stateElapsedMs = 0
      }
    } else if (state.subPhase === 'peaceOnce') {
      const s = sampleClip(manifest.clips.peace, state.clipMs, false)
      catPose = {sheet: 'peace', tile: s.index, face: null, x: leftX, translateY: s.translateY}
      spiritPose = reactiveSpiritPose({
        tSec: now / 1000,
        mode: 'greet',
        anchorX: leftX,
        stateElapsedSec: state.stateElapsedMs / 1000,
        leftX,
      })
      if (s.done) {
        state.subPhase = 'restOnce'
        state.clipMs = 0
        state.stateElapsedMs = 0
      }
    } else if (state.subPhase === 'restOnce') {
      const s = sampleClip(manifest.clips.rest, state.clipMs, false)
      catPose = {sheet: 'rest', tile: s.index, face: null, x: leftX, translateY: s.translateY}
      spiritPose = reactiveSpiritPose({
        tSec: now / 1000,
        mode: 'rest',
        anchorX: leftX,
        stateElapsedSec: state.stateElapsedMs / 1000,
        leftX,
      })
      if (s.done) {
        state.subPhase = images.sleep ? 'sitToSleep' : 'sleepLoop'
        state.clipMs = 0
        state.stateElapsedMs = 0
      }
    } else if (state.subPhase === 'sitToSleep') {
      // Smooth cushion-drop + cross-fade from standing rest end-frame into seated dozing pose
      const u = Math.min(1, state.clipMs / 620)
      const ease = 0.5 - 0.5 * Math.cos(Math.PI * u)
      const settle = Math.sin(u * Math.PI) * 3.5 * (1 - u * 0.4)
      const lastRestIdx = Math.max(0, manifest.clips.rest.length - 1)
      catPose = {
        sheet: 'rest',
        tile: lastRestIdx,
        face: null,
        x: leftX,
        translateY: ease * 10,
        sx: 1 + ease * 0.04,
        sy: 1 - ease * 0.09,
        alpha: Math.max(0, 1 - Math.min(1, u * 1.18)),
        blendTo: {
          sheet: 'sleep',
          tile: 0,
          alpha: Math.max(0, Math.min(1, (u - 0.14) / 0.72)),
          translateY: (1 - ease) * -8 + ease * SLEEP_DROP_Y + settle,
          sx: 1 + (1 - ease) * -0.02 + (settle > 0 ? 0.016 : 0),
          sy: 1 + (1 - ease) * 0.04 - (settle > 0 ? 0.024 : 0),
        },
      }
      spiritPose = reactiveSpiritPose({
        tSec: now / 1000,
        mode: 'rest',
        anchorX: leftX,
        stateElapsedSec: u * 0.7,
        leftX,
      })
      if (u >= 1) {
        state.subPhase = 'sleepLoop'
        state.clipMs = 0
        state.stateElapsedMs = 0
      }
    } else {
      if (images.sleep) {
        const breath = Math.sin((now / 1000) * (Math.PI * 2 / 3.2))
        catPose = {
          sheet: 'sleep',
          tile: 0,
          face: null,
          x: leftX,
          translateY: SLEEP_DROP_Y,
          sx: 1 - 0.012 * breath,
          sy: 1 + 0.022 * breath,
          zzz: true,
        }
      } else {
        const s = sampleClip(manifest.clips.rest, state.clipMs, true)
        catPose = {sheet: 'rest', tile: s.index, face: null, x: leftX, translateY: s.translateY}
      }
      spiritPose = reactiveSpiritPose({
        tSec: now / 1000,
        mode: 'rest',
        anchorX: leftX,
        stateElapsedSec: 1.0,
        leftX,
      })
    }
  } else if (state.mode === 'celebrate') {
    const s = sampleClip(manifest.clips.celebrate, state.clipMs, false)
    catPose = {sheet: 'celebrate', tile: s.index, face: null, x: state.currentX, translateY: s.translateY}
    spiritPose = reactiveSpiritPose({
      tSec: now / 1000,
      mode: 'celebrate',
      anchorX: state.currentX,
      stateElapsedSec: state.stateElapsedMs / 1000,
      leftX,
    })
    if (s.done && !state.manualLock) {
      setPetMode('returnRest')
    } else if (s.done) {
      state.clipMs = 0
      state.stateElapsedMs = 0
    }
  } else if (state.mode === 'greet') {
    const s = sampleClip(manifest.clips.peace, state.clipMs, false)
    catPose = {sheet: 'peace', tile: s.index, face: null, x: state.currentX, translateY: s.translateY}
    spiritPose = reactiveSpiritPose({
      tSec: now / 1000,
      mode: 'greet',
      anchorX: state.currentX,
      stateElapsedSec: state.stateElapsedMs / 1000,
      leftX,
    })
    if (s.done && !state.manualLock) {
      setPetMode('rest')
    } else if (s.done) {
      state.clipMs = 0
      state.stateElapsedMs = 0
    }
  } else if (state.mode === 'rest') {
    const rx = state.manualLock ? state.currentX : leftX
    const s = sampleClip(manifest.clips.rest, state.clipMs, true)
    catPose = {sheet: 'rest', tile: s.index, face: null, x: rx, translateY: s.translateY}
    spiritPose = reactiveSpiritPose({
      tSec: now / 1000,
      mode: 'rest',
      anchorX: rx,
      stateElapsedSec: state.stateElapsedMs / 1000,
      leftX,
    })
  }

  state.currentX = catPose.x

  // Render HiDPI Canvas aligned with SVG viewBox (xMidYMax meet)
  const cw = catCanvas.width
  const ch = catCanvas.height
  ctx.clearRect(0, 0, cw, ch)

  const scale = Math.min(cw / STAGE_W, ch / STAGE_H) * state.scale
  const offsetX = (cw - STAGE_W * scale) / 2
  const offsetY = ch - STAGE_H * scale

  ctx.save()
  ctx.translate(offsetX, offsetY)
  ctx.scale(scale, scale)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'

  const lift = Math.max(0, -catPose.translateY) / 33
  drawFloorGlow(catPose.x, lift)

  const drawLayeredSprite = (sheet, tile, face, ty, sx, sy, alpha = 1) => {
    if (alpha <= 0.005) return
    ctx.save()
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha))
    ctx.translate(catPose.x, RAIL_Y + ty)
    ctx.scale(sx, sy)
    ctx.translate(-catPose.x, -(RAIL_Y + ty))
    drawSprite(sheet, tile, catPose.x - LOGICAL_CELL / 2, RAIL_Y - LOGICAL_CELL + ty + 4, LOGICAL_CELL)
    drawWalkFace(face, catPose.x - LOGICAL_CELL / 2, RAIL_Y - LOGICAL_CELL + ty + 4, LOGICAL_CELL)
    ctx.restore()
  }

  if (catPose.blendTo || catPose.sx !== undefined || catPose.sy !== undefined || catPose.alpha !== undefined) {
    drawLayeredSprite(
      catPose.sheet,
      catPose.tile,
      catPose.face,
      catPose.translateY,
      catPose.sx ?? 1,
      catPose.sy ?? 1,
      catPose.alpha ?? 1
    )
    if (catPose.blendTo) {
      drawLayeredSprite(
        catPose.blendTo.sheet,
        catPose.blendTo.tile,
        catPose.blendTo.face ?? null,
        catPose.blendTo.translateY ?? 0,
        catPose.blendTo.sx ?? 1,
        catPose.blendTo.sy ?? 1,
        catPose.blendTo.alpha ?? 1
      )
    }
  } else {
    const catLeft = catPose.x - LOGICAL_CELL / 2
    const catTop = RAIL_Y - LOGICAL_CELL + catPose.translateY + 4
    drawSprite(catPose.sheet, catPose.tile, catLeft, catTop, LOGICAL_CELL)
    drawWalkFace(catPose.face, catLeft, catTop, LOGICAL_CELL)
  }
  if (catPose.zzz) drawSleepZzz(catPose.x, now / 1000)
  ctx.restore()

  // Update vector Star Spirit SVG (match cat canvas scale around xMidYMax anchor)
  const sv = state.scale
  const stx = (STAGE_W * (1 - sv)) / 2
  const sty = STAGE_H * (1 - sv)
  spiritRoot.setAttribute('transform', `translate(${stx.toFixed(2)} ${sty.toFixed(2)}) scale(${sv.toFixed(4)})`)
  spiritRoot.innerHTML = renderSpiritGroup(spiritPose, RAIL_Y)
}

function wireTauriBridge() {
  const tauri = window.__TAURI__
  if (!tauri?.event?.listen) return

  tauri.event.listen('pet://state', ({payload}) => {
    if (!payload) return
    state.manualLock = Boolean(payload.manual)
    if (payload.mode) setPetMode(payload.mode, {manual: Boolean(payload.manual)})
    if (payload.theme) {
      state.theme = payload.theme
      document.body.classList.toggle('light', payload.theme === 'light')
    }
    if (typeof payload.scale === 'number') state.scale = payload.scale
  })

  tauri.event.listen('pet://opacity', ({payload}) => {
    if (typeof payload === 'number') {
      stageWrap.style.opacity = String(payload)
    }
  })
}

function wirePreviewHud() {
  if (!IS_PREVIEW) return
  for (const btn of document.querySelectorAll('#preview-hud button[data-state]')) {
    btn.addEventListener('click', () => setPetMode(btn.dataset.state, {manual: true}))
  }
  document.getElementById('btn-theme')?.addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark'
    document.body.classList.toggle('light', state.theme === 'light')
  })
}

function hostLog(msg) {
  try {
    window.__TAURI__?.core?.invoke?.('ui_log', {msg: String(msg)})
  } catch {}
}

async function boot() {
  try {
    hostLog(`booting with ASSETS_BASE=${ASSETS_BASE}`)
    const res = await fetch(`${ASSETS_BASE}/manifest.json`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    manifest = await res.json()

    await Promise.all(
      Object.entries(manifest.sheets).map(async ([key, meta]) => {
        images[key] = await loadImage(`${ASSETS_BASE}/${meta.file}`)
      })
    )

    patrolTimeline = buildPatrolTimeline(manifest)
    walkOutTimeline = buildWalkTimeline(manifest.clips.patrolOut, false)
    walkBackTimeline = buildWalkTimeline(manifest.clips.patrolBack, true)
    state.mode = 'returnRest'
    state.subPhase = 'sleepLoop'
    state.currentX = LEFT_X
    hostLog(`HD Ready: ${Object.keys(images).length} sheets loaded (${patrolTimeline.events.length} patrol events)`)
    if (statusEl) {
      statusEl.textContent = `HD Ready · 222×222px · 60fps Vector Spirit`
    }

    wireTauriBridge()
    wirePreviewHud()
    requestAnimationFrame(frame)
  } catch (err) {
    console.error('[starlight-pet] boot failed:', err)
    hostLog(`BOOT ERROR: ${err?.stack || err?.message || err}`)
    if (statusEl) statusEl.textContent = `Error: ${err.message}`
  }
}

boot()
