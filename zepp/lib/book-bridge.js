import { MessageBuilder } from '../vendor/zepp-message/message'

// Zepp OS 1.0 registers the native callback in App.onCreate, as in the ToDoList sample.
export function openBookBridge(data) {
  try {
    if (typeof hmBle === 'undefined' || typeof hmBle.createConnect !== 'function') {
      throw new Error('当前手表环境不支持 Zepp 蓝牙通信')
    }
    const bridge = new MessageBuilder({ appId: hmApp.packageInfo().appId })
    bridge.connect()
    data.transferBridge = bridge
  } catch (error) {
    data.transferBridgeError = error
    console.log('WatchReader BLE: initialization failed', String(error))
  }
}

export function bookBridge() {
  const data = getApp()._options.globalData
  if (!data.transferBridge) throw data.transferBridgeError || new Error('蓝牙未初始化，请退出并重新打开 WatchReader')
  return data.transferBridge
}

export function cancelBookRequest() {
  const data = getApp()._options.globalData
  const bridge = data.transferBridge
  if (bridge && bridge.cancelRequest) bridge.cancelRequest(new Error('已取消'))
}

export function closeBookBridge(data) {
  const bridge = data.transferBridge
  data.transferBridge = null
  if (bridge) {
    try { bridge.disConnect() } catch (_) { /* The native connection may already be gone. */ }
  }
}
