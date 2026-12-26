import './buffer'
import './logger'
import { EventBus } from './event'
import { Deferred } from './defer'
import { TransferPromise } from './promise'
import { scheduleTimeout, cancelTimeout } from './setTimeout'
import { json2buf, buf2json, bin2hex, str2buf } from './data'
import { isHmBleDefined, isHmAppDefined } from './js-module'

let logger

function initLogger() {
  if (isHmAppDefined()) {
    logger = Logger.getLogger('device-message')
    // logger.level = logger.levels.warn
  } else {
    logger = Logger.getLogger('side-message')
  }
}

const DEBUG = false

export const MESSAGE_SIZE = 3600
export const MESSAGE_HEADER = 16
export const MESSAGE_PAYLOAD = MESSAGE_SIZE - MESSAGE_HEADER
export const HM_MESSAGE_PROTO_HEADER = 66
export const HM_MESSAGE_PROTO_PAYLOAD = MESSAGE_PAYLOAD - HM_MESSAGE_PROTO_HEADER

export const MessageFlag = {
  Runtime: 0x0,
  App: 0x1
}

export const MessageType = {
  Shake: 0x1,
  Close: 0x2,
  Heart: 0x3,
  Data: 0x4,
  DataWithSystemTool: 0x5,
  Log: 0x6
}

export const MessageRuntimeType = {
  Invoke: 0x1
}
export const MessageVersion = {
  Version1: 0x1
}

export const MessagePayloadType = {
  Request: 0x1,
  Response: 0x2,
  Notify: 0x3
}

export const DataType = {
  empty: 'empty',
  json: 'json',
  text: 'text',
  bin: 'bin'
}

export const MessagePayloadDataTypeOp = {
  EMPTY: 0x0,
  TEXT: 0x1,
  JSON: 0x2,
  BIN: 0x3
}

export function getDataType(type) {
  switch (type.toLowerCase()) {
    case DataType.json:
      return MessagePayloadDataTypeOp.JSON
      break
    case DataType.text:
      return MessagePayloadDataTypeOp.TEXT
      break
    case DataType.bin:
      return MessagePayloadDataTypeOp.BIN
      break
    case DataType.empty:
      return MessagePayloadDataTypeOp.EMPTY
      break
    default:
      return MessagePayloadDataTypeOp.TEXT
  }
}

// 中续，结束
export const MessagePayloadOpCode = {
  Continued: 0x0,
  Finished: 0x1
}

let traceId = 10000
export function genTraceId() {
  return traceId++
}

let spanId = 1000
export function genSpanId() {
  return spanId++
}

export function getTimestamp(t = Date.now()) {
  return t % 10000000
}

class InvokeAppProto {
  constructor(messageBuilder) {
    this.messageBuilder = messageBuilder
  }

  encode(obj) {
    const payload = json2buf(obj)
    return this.buildBin(payload)
  }

  decode(bin) {
    const message = this.readBin(bin)
    return bin2json(message.payload)
  }

  isInvokeProto(flag, version, type) {
    return flag === MessageFlag.Runtime && type === MessageRuntimeType.Invoke
  }

  buildBin(payload, opts = {}) {
    // opts 覆盖头部选项
    return this.messageBuilder.buildBin({
      flag: MessageFlag.Runtime,
      version: MessageVersion.Version1,
      type: MessageRuntimeType.Invoke,
      port1: 0,
      port2: 0,
      appId: this.messageBuilder.appId,
      extra: 0,
      ...opts,
      payload
    })
  }

  readBin(bin) {
    return this.messageBuilder.readBin(bin)
  }
}

class Session extends EventBus {
  constructor(id, type, ctx) {
    super()
    this.id = id
    this.type = type // payloadType
    this.ctx = ctx
    this.tempBuf = null
    this.chunks = []
    this.count = 0
    this.finishChunk = null
  }

  addChunk(payload) {
    if (payload.opCode === MessagePayloadOpCode.Finished) {
      this.count = payload.seqId
      this.finishChunk = payload
    }

    if (payload.payloadLength !== payload.payload.byteLength) {
      logger.error(
        'receive chunk data length error, expect %d but %d',
        payload.payloadLength,
        payload.payload.byteLength
      )
      this.emit(
        'error',
        Error(
          `receive chunk data length error, expect ${payload.payloadLength} but ${payload.payload.byteLength}`
        )
      )
      return
    }

    this.chunks.push(payload)
    this.checkIfReceiveAllChunks()
  }

  checkIfReceiveAllChunks() {
    if (this.count !== this.chunks.length || !this.finishChunk) return

    if (this.count === 1) {
      const chunk = this.chunks[0]
      if (!chunk || chunk.seqId !== 1) {
        this.releaseBuf()
        this.emit('error', Error('receive data error'))
        return
      }
      this.tempBuf = chunk.payload
    } else {
      const ordered = new Array(this.count)
      let total = 0
      for (let i = 0; i < this.chunks.length; i++) {
        const chunk = this.chunks[i]
        if (chunk.seqId < 1 || chunk.seqId > this.count || ordered[chunk.seqId - 1]) {
          this.releaseBuf()
          this.emit('error', Error('receive data error'))
          return
        }
        ordered[chunk.seqId - 1] = chunk.payload
        total += chunk.payload.byteLength
      }
      const merged = Buffer.alloc(total)
      let pos = 0
      for (let i = 0; i < this.count; i++) {
        const part = ordered[i]
        merged.set(part, pos)
        pos += part.byteLength
      }
      this.tempBuf = merged
    }

    this.finishChunk.payload = this.tempBuf
    this.finishChunk.payloadLength = this.finishChunk.payload.byteLength

    if (this.finishChunk.totalLength !== this.finishChunk.payloadLength) {
      logger.error(
        'receive full data length error, expect %d but %d',
        this.finishChunk.payloadLength,
        this.finishChunk.payload.byteLength
      )
      this.emit(
        'error',
        Error(
          `receive full data length error, expect ${this.finishChunk.payloadLength} but ${this.finishChunk.payload.byteLength}`
        )
      )
      return
    }

    this.emit('data', this.finishChunk)
  }

  getLength() {
    return this.tempBufLength
  }
  releaseBuf() {
    this.tempBuf = null
    this.chunks = []
    this.finishChunk = null
    this.count = 0
  }
}

class SessionMgr {
  constructor() {
    this.sessions = new Map()
  }

  key(session) {
    return `${session.id}:${session.type}`
  }

  newSession(id, type, ctx) {
    const newSession = new Session(id, type, ctx)
    this.sessions.set(this.key(newSession), newSession)
    return newSession
  }

  destroy(session) {
    session.releaseBuf()
    this.sessions.delete(this.key(session))
  }

  has(id, type) {
    return this.sessions.has(
      this.key({
        id,
        type
      })
    )
  }

  getById(id, type) {
    return this.sessions.get(
      this.key({
        id,
        type
      })
    )
  }

  clear() {
    this.sessions.clear()
  }
}

export class MessageBuilder extends EventBus {
  constructor(
    {
      appId = 0,
      appDevicePort = 20,
      appSidePort = 0,
      ble = isHmBleDefined() ? hmBle : undefined
    } = {
      appId: 0,
      appDevicePort: 20,
      appSidePort: 0,
      ble: isHmBleDefined() ? hmBle : undefined
    }
  ) {
    super()
    initLogger()
    this.isDevice = isHmBleDefined()
    this.isSide = !this.isDevice

    this.appId = appId
    this.appDevicePort = appDevicePort
    this.appSidePort = appSidePort
    this.ble = ble
    this.nativeFrames = 0
    this.handshakeAttempts = 0
    this.sendMsg = this.getSafeSend()
    this.chunkSize = MESSAGE_PAYLOAD
    this.tempBuf = null
    this.shakeTask = Deferred()
    this.waitingShakePromise = this.shakeTask.promise
    this.sessionMgr = new SessionMgr()

    if (isHmAppDefined() && DEBUG) {
      logger.connect({
        log: (logEvent) => {
          this.log(JSON.stringify(logEvent))
        }
      })
    }
  }

  getMessageSize() {
    return MESSAGE_SIZE
  }

  getMessagePayloadSize() {
    return MESSAGE_PAYLOAD
  }

  getMessageHeaderSize() {
    return MESSAGE_HEADER
  }

  buf2Json(buf) {
    return buf2json(buf)
  }

  json2Buf(json) {
    return json2buf(buf)
  }

  now(t = Date.now()) {
    return getTimestamp(t)
  }

  connect(cb) {
    this.on('message', (message) => {
      this.onMessage(message)
    })

    this.ble && this.ble.createConnect((index, data, size) => {
      if (!this.count('message')) return
      this.nativeFrames++
      const available = data && (data.byteLength || data.length) || 0
      const length = Number.isInteger(size) && size > 0 ? size : available
      if (this.nativeFrames <= 3 && this.appSidePort === 0) {
        console.log('WatchReader BLE: callback', index, size, available)
      }
      if (length < MESSAGE_HEADER || length > MESSAGE_SIZE || length > available) return
      try {
        const bytes = Buffer.from(data)
        this.onFragmentData(length === bytes.byteLength ? bytes : bytes.subarray(0, length))
      } catch (error) {
        this.emit('error', error)
      }
    })

    this.tryShake()
    cb && cb(this)
  }

  disConnect(cb) {
    logger.debug('app ble disconnect')
    this.off('message')
    if (this.cancelRequest) this.cancelRequest(Error('蓝牙连接已结束'))
    this.sessionMgr.clear()
    try { this.sendClose() }
    finally { this.ble && this.ble.disConnect() }

    cb && cb(this)
  }

  listen(cb) {
    messaging &&
      messaging.peerSocket.addListener('message', (message) => {
        DEBUG &&
          logger.warn('[RAW] [R] receive size=>%d bin=>%s', message.byteLength, bin2hex(message))
        this.onMessage(message)
      })

    this.waitingShakePromise = TransferPromise.resolve()
    cb && cb(this)
  }

  buildBin(data) {
    if (data.payload.byteLength > this.chunkSize) {
      throw new Error(`${data.payload.byteLength} greater than max size of ${this.chunkSize}`)
    }

    const size = this.getMessageHeaderSize() + data.payload.byteLength
    let buf = Buffer.alloc(size)
    let offset = 0

    buf.writeUInt8(data.flag, offset)
    offset += 1

    buf.writeUInt8(data.version, offset)
    offset += 1

    buf.writeUInt16LE(data.type, offset)
    offset += 2

    buf.writeUInt16LE(data.port1, offset)
    offset += 2

    buf.writeUInt16LE(data.port2, offset)
    offset += 2

    buf.writeUInt32LE(data.appId, offset)
    offset += 4

    buf.writeUInt32LE(data.extra, offset)
    offset += 4

    buf.fill(data.payload, offset, data.payload.byteLength + offset)

    return buf
  }

  buildShake() {
    return this.buildBin({
      flag: MessageFlag.App,
      version: MessageVersion.Version1,
      type: MessageType.Shake,
      port1: this.appDevicePort,
      port2: this.appSidePort,
      appId: this.appId,
      extra: 0,
      payload: Buffer.from([this.appId])
    })
  }

  sendShake() {
    if (this.appSidePort === 0) {
      const shake = this.buildShake()
      this.sendMsg(shake)
    }
  }

  tryShake() {
    this.handshakeAttempts++
    try {
      this.sendShake()
      console.log('WatchReader BLE: handshake sent', this.appId, this.handshakeAttempts)
    } catch (error) {
      console.log('WatchReader BLE: handshake send failed', this.handshakeAttempts, String(error))
    }
  }

  buildClose() {
    return this.buildBin({
      flag: MessageFlag.App,
      version: MessageVersion.Version1,
      type: MessageType.Close,
      port1: this.appDevicePort,
      port2: this.appSidePort,
      appId: this.appId,
      extra: 0,
      payload: Buffer.from([this.appId])
    })
  }

  sendClose() {
    if (this.appSidePort !== 0) {
      const close = this.buildClose()

      this.sendMsg(close)
    }
  }

  readBin(arrayBuf) {
    const buf = Buffer.from(arrayBuf)
    let offset = 0

    const flag = buf.readUInt8(offset)
    offset += 1

    const version = buf.readUInt8(offset)
    offset += 1

    const type = buf.readUInt16LE(offset)
    offset += 2

    const port1 = buf.readUInt16LE(offset)
    offset += 2

    const port2 = buf.readUInt16LE(offset)
    offset += 2

    const appId = buf.readUInt32LE(offset)
    offset += 4

    const extra = buf.readUInt32LE(offset)
    offset += 4

    const payload = buf.subarray(offset)

    return {
      flag,
      version,
      type,
      port1,
      port2,
      appId,
      extra,
      payload
    }
  }

  // opts 覆盖头部选项
  buildData(payload, opts = {}) {
    return this.buildBin({
      flag: MessageFlag.App,
      version: MessageVersion.Version1,
      type: MessageType.Data,
      port1: this.appDevicePort,
      port2: this.appSidePort,
      appId: this.appId,
      extra: 0,
      ...opts,
      payload
    })
  }

  sendBin(buf, debug = DEBUG) {
    // ble 发送消息
    debug && logger.warn('[RAW] [S] send size=%d bin=%s', buf.byteLength, bin2hex(buf.buffer))
    const result = this.ble.send(buf.buffer, buf.byteLength)

    if (result === false) {
      throw Error('send message error')
    }
  }

  sendBinBySide(buf, debug = DEBUG) {
    // side 发送消息
    debug && logger.warn('[RAW] [S] send size=%d bin=%s', buf.byteLength, bin2hex(buf.buffer))
    messaging.peerSocket.send(buf.buffer)
  }

  // 通用获取逻辑
  getSafeSend() {
    if (this.isDevice) {
      return this.sendBin.bind(this)
    } else {
      return this.sendBinBySide.bind(this)
    }
  }

  _logSend(buf) {
    this.sendMsg(buf, false)
  }

  // 大数据的复杂头部分包协议
  sendHmProtocol(
    { requestId, dataBin, type, contentType, dataType },
    { messageType = MessageType.Data } = {}
  ) {
    const headerSize = 0
    const hmDataSize = HM_MESSAGE_PROTO_PAYLOAD
    const userDataLength = dataBin.byteLength

    let offset = 0
    const _buf = Buffer.alloc(hmDataSize)
    const traceId = requestId ? requestId : genTraceId()
    const spanId = genSpanId()
    let seqId = 1

    const count = Math.ceil(userDataLength / hmDataSize)

    function genSeqId() {
      return seqId++
    }

    for (let i = 1; i <= count; i++) {
      this.errorIfBleDisconnect()
      if (i === count) {
        // last
        const tailSize = userDataLength - offset
        const tailBuf = Buffer.alloc(headerSize + tailSize)

        dataBin.copy(tailBuf, headerSize, offset, offset + tailSize)
        offset += tailSize
        this.sendDataWithSession(
          {
            traceId,
            spanId: spanId,
            seqId: genSeqId(),
            payload: tailBuf,
            type,
            opCode: MessagePayloadOpCode.Finished,
            totalLength: userDataLength,
            contentType,
            dataType
          },
          {
            messageType
          }
        )

        break
      }

      dataBin.copy(_buf, headerSize, offset, offset + hmDataSize)
      offset += hmDataSize

      this.sendDataWithSession(
        {
          traceId,
          spanId: spanId,
          seqId: genSeqId(),
          payload: _buf,
          type,
          opCode: MessagePayloadOpCode.Continued,
          totalLength: userDataLength,
          contentType,
          dataType
        },
        {
          messageType
        }
      )
    }

    if (offset === userDataLength) {
      DEBUG && logger.debug('HmProtocol send ok msgSize=> %d dataSize=> %d', offset, userDataLength)
    } else {
      DEBUG &&
        logger.error('HmProtocol send error msgSize=> %d dataSize=> %d', offset, userDataLength)
    }
  }

  // 大数据的简单分包协议
  sendSimpleProtocol({ dataBin }, { messageType = MessageType.Data } = {}) {
    const dataSize = this.chunkSize
    const headerSize = 0
    const userDataLength = dataBin.byteLength

    let offset = 0
    const _buf = Buffer.alloc(dataSize)

    const count = Math.ceil(userDataLength / dataSize)

    for (let i = 1; i <= count; i++) {
      if (i === count) {
        // last
        const tailSize = userDataLength - offset
        const tailBuf = Buffer.alloc(headerSize + tailSize)

        dataBin.copy(tailBuf, headerSize, offset, offset + tailSize)
        offset += tailSize
        this.sendSimpleData(
          {
            payload: tailBuf
          },
          {
            messageType
          }
        )

        break
      }

      dataBin.copy(_buf, headerSize, offset, offset + dataSize)
      offset += dataSize

      this.sendSimpleData(
        {
          payload: _buf
        },
        {
          messageType
        }
      )
    }

    if (offset === userDataLength) {
      // logger.debug('SimpleProtocol send ok msgSize=> %d dataSize=> %d', offset, userDataLength)
    } else {
      // logger.error('SimpleProtocol send error msgSize=> %d dataSize=> %d', offset, userDataLength)
    }
  }

  sendJson({ requestId = 0, json, type = MessagePayloadType.Request, contentType, dataType }) {
    const packageBin = json2buf(json)
    const traceId = requestId ? requestId : genTraceId()

    this.sendHmProtocol({
      requestId: traceId,
      dataBin: packageBin,
      type,
      contentType,
      dataType
    })
  }

  sendBuf({ requestId = 0, buf, type = MessagePayloadType.Request, contentType, dataType }) {
    const traceId = requestId ? requestId : genTraceId()

    return this.sendHmProtocol({
      requestId: traceId,
      dataBin: buf,
      type,
      contentType,
      dataType
    })
  }

  sendLog(str) {
    const packageBuf = str2buf(str)
    this.sendSimpleProtocol(
      {
        dataBin: packageBuf
      },
      {
        messageType: MessageType.Log
      }
    )
  }

  sendDataWithSession(
    { traceId, spanId, seqId, payload, type, opCode, totalLength, contentType, dataType },
    { messageType }
  ) {
    const payloadBin = this.buildPayload({
      traceId,
      spanId,
      seqId,
      totalLength,
      type,
      opCode,
      payload,
      contentType,
      dataType
    })

    let data = this.isDevice
      ? this.buildData(payloadBin, {
          type: messageType
        })
      : payloadBin

    this.sendMsg(data)
  }

  sendSimpleData({ payload }, { messageType }) {
    let data = this.isDevice
      ? this.buildData(payload, {
          type: messageType
        })
      : payload

    this._logSend(data)
  }

  buildPayload(data) {
    const size = HM_MESSAGE_PROTO_HEADER + data.payload.byteLength
    let buf = Buffer.alloc(size)
    let offset = 0

    // header
    // traceId
    buf.writeUInt32LE(data.traceId, offset)
    offset += 4

    // parentId
    buf.writeUInt32LE(0, offset)
    offset += 4

    // spanId
    buf.writeUInt32LE(data.spanId, offset)
    offset += 4

    // seqId // 顺序 id,消息部分顺序序列号
    buf.writeUInt32LE(data.seqId, offset)
    offset += 4

    // message total length
    buf.writeUInt32LE(data.totalLength, offset)
    offset += 4

    // payload length 当前
    buf.writeUInt32LE(data.payload.byteLength, offset)
    offset += 4

    // payload type
    buf.writeUInt8(data.type, offset)
    offset += 1

    // opCode
    buf.writeUInt8(data.opCode, offset)
    offset += 1

    // timestamp1
    buf.writeUInt32LE(this.now(), offset)
    offset += 4

    // timestamp2
    buf.writeUInt32LE(0, offset)
    offset += 4

    // timestamp3
    buf.writeUInt32LE(0, offset)
    offset += 4

    // timestamp4
    buf.writeUInt32LE(0, offset)
    offset += 4

    // timestamp5
    buf.writeUInt32LE(0, offset)
    offset += 4

    // timestamp6
    buf.writeUInt32LE(0, offset)
    offset += 4

    // timestamp7
    buf.writeUInt32LE(0, offset)
    offset += 4

    // request content data type
    buf.writeUInt8(data.contentType, offset)
    offset += 1

    // response data type
    buf.writeUInt8(data.dataType, offset)
    offset += 1

    buf.writeUInt16LE(0, offset)
    offset += 2

    // extra1
    buf.writeUInt32LE(0, offset)
    offset += 4

    // extra2
    buf.writeUInt32LE(0, offset)
    offset += 4

    // payload
    buf.fill(data.payload, offset, data.payload.byteLength + offset)

    return buf
  }

  readPayload(arrayBuf) {
    const buf = Buffer.from(arrayBuf)
    let offset = 0

    const traceId = buf.readUInt32LE(offset)
    offset += 4

    const parentId = buf.readUInt32LE(offset)
    offset += 4

    const spanId = buf.readUInt32LE(offset)
    offset += 4

    const seqId = buf.readUInt32LE(offset)
    offset += 4

    const totalLength = buf.readUInt32LE(offset)
    offset += 4

    const payloadLength = buf.readUInt32LE(offset)
    offset += 4

    const payloadType = buf.readUInt8(offset)
    offset += 1

    const opCode = buf.readUInt8(offset)
    offset += 1

    const timestamp1 = buf.readUInt32LE(offset)
    offset += 4

    const timestamp2 = buf.readUInt32LE(offset)
    offset += 4

    const timestamp3 = buf.readUInt32LE(offset)
    offset += 4

    const timestamp4 = buf.readUInt32LE(offset)
    offset += 4

    const timestamp5 = buf.readUInt32LE(offset)
    offset += 4

    const timestamp6 = buf.readUInt32LE(offset)
    offset += 4

    const timestamp7 = buf.readUInt32LE(offset)
    offset += 4

    // request data type
    const contentType = buf.readUInt8(offset)
    offset += 1

    // response data type
    const dataType = buf.readUInt8(offset)
    offset += 1

    const extra1 = buf.readUInt16LE(offset)
    offset += 2

    const extra2 = buf.readUInt32LE(offset)
    offset += 4

    const extra3 = buf.readUInt32LE(offset)
    offset += 4

    const payload = buf.subarray(offset)

    return {
      traceId,
      parentId,
      spanId,
      seqId,
      totalLength,
      payloadLength,
      payloadType,
      opCode,
      contentType,
      dataType,
      timestamp1,
      timestamp2,
      timestamp3,
      timestamp4,
      timestamp5,
      timestamp6,
      timestamp7,
      extra1,
      extra2,
      extra3,
      payload
    }
  }

  onFragmentData(bin) {
    const data = this.readBin(bin)
    this.emit('raw', bin)
    if (data.flag !== MessageFlag.App) return

    DEBUG && logger.debug('receive data=>', JSON.stringify(data))
    if (data.flag === MessageFlag.App && data.type === MessageType.Shake && data.port2 > 0) {
      console.log('WatchReader BLE: handshake accepted', data.port1, data.port2)
      this.appSidePort = data.port2
      logger.debug('appSidePort=>', data.port2)
      this.shakeTask.resolve()
      this.emit('handshake')
    } else if (
      data.flag === MessageFlag.App &&
      data.type === MessageType.Data &&
      data.port2 === this.appSidePort
    ) {
      this.emit('message', data.payload)
      this.emit('read', data)
    } else if (
      data.flag === MessageFlag.App &&
      data.type === MessageType.DataWithSystemTool &&
      data.port2 === this.appSidePort
    ) {
      this.emit('message', data.payload)
      this.emit('read', data)
    } else if (
      data.flag === MessageFlag.App &&
      data.type === MessageType.Log &&
      data.port2 === this.appSidePort
    ) {
      this.emit('log', data.payload)
    } else {
      logger.error('error appSidePort=>%d data=>%j', this.appSidePort, data)
    }
  }

  errorIfBleDisconnect() {}

  onMessage(messagePayload) {
    const payload = this.readPayload(messagePayload)
    let session = this.sessionMgr.getById(payload.traceId, payload.payloadType)

    if (!session) {
      session = this.sessionMgr.newSession(payload.traceId, payload.payloadType, this)

      // TODO: 需要考虑缓冲，监听回调要放到启动之前，或者没有增加监听就缓存请求
      session.on('data', (fullPayload) => {
        if (fullPayload.opCode === MessagePayloadOpCode.Finished) {
          if (fullPayload.payloadType === MessagePayloadType.Request) {
            this.emit('request', {
              request: fullPayload,
              response: ({ data }) => {
                this.response({
                  requestId: fullPayload.traceId,
                  contentType: fullPayload.contentType,
                  dataType: fullPayload.dataType,
                  data
                })
              }
            })
          } else if (fullPayload.payloadType === MessagePayloadType.Response) {
            this.emit('response', fullPayload)
          } else if (fullPayload.payloadType === MessagePayloadType.Notify) {
            this.emit('call', fullPayload)
          }

          this.emit('data', fullPayload)
          this.sessionMgr.destroy(session)
        }
      })

      session.on('error', (error) => {
        this.sessionMgr.destroy(session)
        this.emit('error', error)
      })
    }

    session.addChunk(payload)
  }

  /**
   * 发送请求
   * @param {object buffer arraybuffer arraybuffer like} data 传输的数据
   * @param {*} opts
   * @returns
   */
  request(data, options, complete) {
    if (this.cancelRequest) {
      complete(new Error('已有传书请求'))
      return
    }
    const requestId = genTraceId()
    let deadline, retryTimer
    let retries = 0
    let sent = false
    let settled = false
    const finish = (error, result) => {
      if (settled) return
      settled = true
      if (deadline != null) cancelTimeout(deadline)
      if (retryTimer != null) cancelTimeout(retryTimer)
      this.off('response', response)
      this.off('error', fail)
      this.off('handshake', send)
      this.cancelRequest = null
      complete(error, result)
    }
    const fail = error => finish(error)
    const schedule = (callback, delay) => {
      try { return scheduleTimeout(callback, delay) }
      catch (_) { console.log('WatchReader BLE: request timer unavailable') }
    }
    const wantBinary = options.dataType === 'bin'
    const response = ({ traceId, payload, dataType }) => {
      if (traceId !== requestId) return
      if (wantBinary || dataType === MessagePayloadDataTypeOp.BIN) {
        finish(null, payload)
        return
      }
      let result
      try { result = buf2json(payload) } catch (error) { fail(error); return }
      finish(null, result)
    }
    const send = () => {
      if (sent || settled) return
      sent = true
      if (retryTimer != null) cancelTimeout(retryTimer)
      try {
        if (options.onSend) options.onSend()
        this.sendJson({
          requestId, json: data, type: MessagePayloadType.Request,
          contentType: MessagePayloadDataTypeOp.JSON,
          dataType: wantBinary ? MessagePayloadDataTypeOp.BIN : MessagePayloadDataTypeOp.JSON
        })
      } catch (error) { fail(error) }
    }
    const retry = () => {
      if (sent || settled || this.appSidePort !== 0) return
      this.tryShake()
      if (!sent && !settled && ++retries < 2) retryTimer = schedule(retry, 2000)
    }
    this.cancelRequest = fail
    this.on('response', response)
    this.on('error', fail)
    if (options.useTimer) {
      deadline = schedule(() => fail(new Error(sent
        ? options.responseTimeoutMessage || 'Zepp 回应超时，请保持手机蓝牙连接'
        : '蓝牙握手超时（' + (this.nativeFrames ? '收到回调' : '无蓝牙回调') + '）')), options.timeout || 10000)
    }
    if (this.appSidePort !== 0) send()
    else {
      this.on('handshake', send)
      if (options.useTimer) retryTimer = schedule(retry, 1500)
      if (retryTimer == null) this.tryShake()
    }
  }

  requestCb(data, opts, cb) {
    const _requestCb = () => {
      const defaultOpts = {
        timeout: 60000,
        contentType: 'json',
        dataType: 'json'
      }

      if (typeof opts === 'function') {
        cb = opts
        opts = defaultOpts
      } else {
        opts = Object.assign(defaultOpts, opts)
      }

      const requestId = genTraceId()
      let timer1 = null
      let hasReturned = false

      const transact = ({ traceId, payload, dataType }) => {
        DEBUG && logger.debug('traceId=>%d payload=>%s', traceId, payload.toString('hex'))
        if (traceId === requestId) {
          let result
          switch (dataType) {
            case MessagePayloadDataTypeOp.TEXT:
              result = buf2str(payload)
              break
            case MessagePayloadDataTypeOp.BIN:
              result = payload
              break
            case MessagePayloadDataTypeOp.JSON:
              result = buf2json(payload)
              break
            default: // text
              result = buf2str(payload)
              break
          }
          DEBUG && logger.debug('request id=>%d payload=>%j', requestId, data)
          DEBUG && logger.debug('response id=>%d payload=>%j', requestId, result)

          timer1 && cancelTimeout(timer1)
          timer1 = null
          this.off('response', transact)
          hasReturned = true
          cb(null, result)
        }
      }

      this.on('response', transact)
      if (Buffer.isBuffer(data)) {
        this.sendBuf({
          requestId,
          buf: data,
          type: MessagePayloadType.Request,
          contentType: MessagePayloadDataTypeOp.BIN,
          dataType: getDataType(opts.dataType)
        })
      } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        this.sendBuf({
          requestId,
          buf: Buffer.from(data),
          type: MessagePayloadType.Request,
          contentType: MessagePayloadDataTypeOp.BIN,
          dataType: getDataType(opts.dataType)
        })
      } else {
        this.sendJson({
          requestId,
          json: data,
          type: MessagePayloadType.Request,
          contentType: MessagePayloadDataTypeOp.JSON,
          dataType: getDataType(opts.dataType)
        })
      }

      timer1 = scheduleTimeout(() => {
        timer1 = null
        if (hasReturned) {
          return
        }

        DEBUG &&
          logger.error(`request time out in ${opts.timeout}ms error=>%d data=>%j`, requestId, data)
        this.off('response', transact)
        cb(Error(`Timed out in ${opts.timeout}ms.`))
      }, opts.timeout)
    }

    return this.waitingShakePromise.then(_requestCb)
  }

  /**
   * 相应接口给当前请求
   * @param {obj} param0
   */
  response({ requestId, contentType, dataType, data }) {
    if (MessagePayloadDataTypeOp.BIN === dataType) {
      this.sendBuf({
        requestId,
        buf: data,
        type: MessagePayloadType.Response,
        contentType,
        dataType
      })
    } else {
      this.sendJson({
        requestId,
        json: data,
        type: MessagePayloadType.Response,
        contentType,
        dataType
      })
    }
  }

  /**
   * call 模式调用接口到伴生服务
   * @param {json | buffer} data
   * @returns
   */
  call(data) {
    return this.waitingShakePromise.then(() => {
      if (Buffer.isBuffer(data)) {
        return this.sendBuf({
          buf: data,
          type: MessagePayloadType.Notify,
          contentType: MessagePayloadDataTypeOp.BIN,
          dataType: MessagePayloadDataTypeOp.EMPTY
        })
      } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        return this.sendBuf({
          buf: Buffer.from(data),
          type: MessagePayloadType.Notify,
          contentType: MessagePayloadDataTypeOp.BIN,
          dataType: MessagePayloadDataTypeOp.EMPTY
        })
      } else {
        return this.sendJson({
          json: data,
          type: MessagePayloadType.Notify,
          contentType: MessagePayloadDataTypeOp.JSON,
          dataType: MessagePayloadDataTypeOp.EMPTY
        })
      }
    })
  }
}
