import { MessageBuilder, MessagePayloadDataTypeOp } from '../vendor/zepp-message/message'
import { createRelay } from './relay'

const bridge = new MessageBuilder()
const relay = createRelay(
  (url, options) => options
    ? fetch({ url, method: options.method || 'GET', headers: options.headers, body: options.body })
    : fetch(url),
  () => settings.settingsStorage.getItem('readerNextLink')
)
AppSideService({
  onInit() {
    console.log('WatchReader Side Service: initialized')
    bridge.on('request', async ctx => {
      const wantsBinary = ctx.request.dataType === MessagePayloadDataTypeOp.BIN
      let response
      try {
        const request = bridge.buf2Json(ctx.request.payload)
        if (request && request.method === 'RN_PING') console.log('WatchReader Side Service: ping received')
        response = await relay(request)
        if (request && request.method === 'RN_SYNC_BOOKS') {
          console.log('WatchReader Side Service: RN_SYNC_BOOKS ' +
            (response.ok === true ? 'ok' : response.unsupported ? 'unsupported' : 'failed'))
        }
        if (request && request.method === 'RN_META') {
          const status = response.status
          console.log('WatchReader Side Service: RN_META ' +
            (status === 404 || status === 405 ? 'HTTP ' + status
              : response.id ? 'ready' : response.idle ? 'idle' : 'failed'))
        }
      } catch (_) {
        const message = 'Zepp 无法读取传书地址，请回到 Reader Next 传书页重新复制'
        if (wantsBinary) {
          const text = Buffer.from(message, 'utf-8')
          const packet = Buffer.alloc(1 + text.length)
          packet[0] = 1
          packet.set(text, 1)
          response = packet
        } else response = { error: message }
      }
      ctx.response({ data: response })
    })
    bridge.listen(() => {})
  },
  onRun() {},
  onDestroy() { bridge.off('request') }
})
