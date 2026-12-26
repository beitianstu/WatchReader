import { isHmTimerDefined } from './js-module.js'
import { getGlobal } from './global.js'

const globalNS = getGlobal()
const TICK = 50

export function isTimerHandle(handle) {
  if (typeof handle === 'number') return Number.isInteger(handle) && handle >= 0
  return handle !== null && typeof handle === 'object'
}

if (isHmTimerDefined() && !globalNS.watchReaderTimers) {
  const pending = new Set()
  let handle = null

  function stop() {
    if (handle == null) return
    const id = handle
    handle = null
    timer.stopTimer(id)
  }

  function tick() {
    const now = Date.now()
    for (const job of Array.from(pending)) {
      if (job.at > now || !pending.delete(job)) continue
      try { job.callback() }
      catch (error) {
        const message = error && error.message
        console.log('WatchReader timer callback failed', typeof message === 'string' ? message : typeof error)
      }
    }
    if (pending.size === 0) stop()
  }

  // App and page bundles share this scheduler. Zepp can reject timer creation
  // from another timer callback, so the receive button starts the native timer.
  globalNS.watchReaderTimers = {
    start() {
      if (handle != null) return
      const id = timer.createTimer(TICK, TICK, tick, 0)
      if (!isTimerHandle(id)) {
        console.log('WatchReader native timer rejected', typeof id)
        throw new Error('手表拒绝启动接收计时器')
      }
      handle = id
    },
    get running() { return handle != null },
    close() { pending.clear(); stop() }
  }

  globalNS.watchReaderTimers.add = (callback, delay) => {
    globalNS.watchReaderTimers.start()
    const job = { callback, at: Date.now() + Math.max(0, delay || 0) }
    pending.add(job)
    return job
  }
  globalNS.watchReaderTimers.remove = job => { pending.delete(job) }
}

export function scheduleTimeout(callback, delay) {
  const device = globalNS.watchReaderTimers
  return device ? device.add(callback, delay) : globalNS.setTimeout(callback, delay)
}

export function cancelTimeout(job) {
  const device = globalNS.watchReaderTimers
  if (device) device.remove(job)
  else globalNS.clearTimeout(job)
}

export function startDeviceTimers() {
  globalNS.watchReaderTimers.start()
}

export function deviceTimersRunning() {
  return globalNS.watchReaderTimers && globalNS.watchReaderTimers.running
}

export function closeDeviceTimers() {
  if (globalNS.watchReaderTimers) globalNS.watchReaderTimers.close()
}
