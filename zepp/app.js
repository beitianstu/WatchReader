import './vendor/zepp-message/device-polyfill'
import { closeDeviceTimers } from './vendor/zepp-message/setTimeout'
import { closeBookBridge, openBookBridge } from './lib/book-bridge'

App({
  globalData: {},
  onCreate() { openBookBridge(this.globalData) },
  onDestroy() {
    closeBookBridge(this.globalData)
    closeDeviceTimers()
  }
})

