export function Deferred() {
  const defer = {}

  defer.promise = new TransferPromise(function (resolve, reject) {
    defer.resolve = resolve
    defer.reject = reject
  })

  return defer
}

export function delay(ms) {
  const defer = Deferred()

  scheduleTimeout(defer.resolve, ms)

  return defer.promise
}

export function timeout(ms, cb) {
  const defer = Deferred()
  ms = ms || 1000

  scheduleTimeout(() => {
    if (cb) {
      cb && cb(defer.resolve, defer.reject)
    } else {
      defer.reject('Timed out in ' + ms + 'ms.')
    }
  }, ms)

  return defer.promise
}
import { TransferPromise } from './promise.js'
import { scheduleTimeout } from './setTimeout.js'

