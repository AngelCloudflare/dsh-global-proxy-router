// 全局分流：按域名/IP/正则 决定走代理还是直连。
// 安装为 undici 全局 dispatcher 后，所有 fetch 自动生效。
// 安全原则：任何异常一律回退直连，绝不因插件缺陷断网。
import { createRequire } from 'node:module'
import net from 'node:net'

const require = createRequire('/opt/dsh/node_modules/x.js')
const undici = require('undici')

// 配置快照缓存时长（毫秒）
const CFG_TTL_MS = 500
// host 决策缓存上限：超过则整体清空重建
const HOST_CACHE_MAX = 2000
// 正则编译缓存上限
const REGEX_CACHE_MAX = 1000
// 异常日志限流（毫秒）
const LOG_COOLDOWN_MS = 10000

// 正则预编译缓存：source -> RegExp | null（null 表示编译失败，避免反复报错）
const regexCache = new Map()
function getRegex(source) {
  let entry = regexCache.get(source)
  if (entry !== undefined) return entry.re
  let re = null
  try {
    re = new RegExp(source)
  } catch {
    re = null
  }
  if (regexCache.size >= REGEX_CACHE_MAX) regexCache.clear()
  regexCache.set(source, { re })
  return re
}

// 规范化代理协议并构造代理 URI（含可选 basic 认证）。
// 支持 socks5 / http / https；socks、socks4、socks4a 在 undici 8 不支持，统一回退为 socks5。
function nodeUri(node) {
  const raw = String(node.protocol || node.socks || 'socks5').toLowerCase()
  const proto = (raw === 'socks' || raw === 'socks4' || raw === 'socks4a') ? 'socks5' : raw
  const host = String(node.host || '')
  const port = Number(node.port) || 1080
  const user = node.user ? String(node.user) : ''
  const pass = node.pass ? String(node.pass) : ''
  const auth = user ? `${encodeURIComponent(user)}${pass ? ':' + encodeURIComponent(pass) : ''}@` : ''
  return `${proto}://${auth}${host}:${port}`
}

function ipToLong(ip) {
  const parts = String(ip).split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const p of parts) {
    const v = Number(p)
    if (!Number.isInteger(v) || v < 0 || v > 255) return null
    n = n * 256 + v
  }
  return n >>> 0
}

function cidrMatch(ip, cidr) {
  const [base, bitsStr] = String(cidr).split('/')
  const bits = Number(bitsStr)
  const ipN = ipToLong(ip)
  const baseN = ipToLong(base)
  if (ipN === null || baseN === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return ((ipN & mask) >>> 0) === ((baseN & mask) >>> 0)
}

function domainMatch(host, value) {
  const h = String(host).toLowerCase().replace(/\.$/, '')
  const v = String(value).toLowerCase().replace(/^\*\./, '').replace(/\.$/, '')
  if (!v) return false
  return h === v || h.endsWith('.' + v)
}

// host 是否命中分流规则（走代理）
// type: domain=域名后缀 | exact=精确域名 | ip=精确IP | cidr=IP网段 | regex=正则
export function hostMatches(host, rules) {
  if (!Array.isArray(rules) || rules.length === 0) return false
  const isIp = net.isIP(host) > 0
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue
    const value = String(rule.value || '').trim()
    if (!value) continue
    const type = rule.type || 'domain'
    if (type === 'domain' || type === 'exact') {
      if (isIp) continue
      if (type === 'exact' ? host.toLowerCase() === value.toLowerCase() : domainMatch(host, value)) return true
    } else if (type === 'ip') {
      if (isIp && host === value) return true
    } else if (type === 'cidr') {
      if (isIp && cidrMatch(host, value)) return true
    } else if (type === 'regex') {
      const re = getRegex(value)
      if (re && re.test(host)) return true
    }
  }
  return false
}

export class RoutingDispatcher extends undici.Dispatcher {
  // configRef: () => 轻量快照 { nodes, rules, defaultPolicy, defaultNode }
  constructor(configRef, logger) {
    super()
    this.configRef = configRef
    this.logger = logger
    this.direct = new undici.Agent({ connect: { timeout: 15000 } })
    this.agents = new Map() // uri -> ProxyAgent
    this._cfg = null
    this._cfgAt = 0
    this._hostCache = new Map() // host -> boolean
    this._lastLogAt = 0
  }

  // 读配置（带 TTL 缓存）；真正刷新时对账清理废弃连接
  _currentConfig() {
    const now = Date.now()
    if (this._cfg && now - this._cfgAt < CFG_TTL_MS) return this._cfg
    let cfg = this.configRef()
    if (!cfg) cfg = {}
    this._cfg = cfg
    this._cfgAt = now
    this._hostCache.clear()
    this._reapAgents(cfg)
    return cfg
  }

  // 关闭配置里已不再使用的代理连接，控制资源占用
  _reapAgents(cfg) {
    const wanted = new Set()
    for (const n of (Array.isArray(cfg.nodes) ? cfg.nodes : [])) {
      if (n && n.host) wanted.add(nodeUri(n))
    }
    for (const [uri, agent] of this.agents) {
      if (!wanted.has(uri)) {
        try { agent.close() } catch {}
        this.agents.delete(uri)
      }
    }
  }

  proxyAgent(node) {
    const uri = nodeUri(node)
    let agent = this.agents.get(uri)
    if (!agent) {
      agent = new undici.ProxyAgent({ uri, connect: { timeout: 15000 } })
      this.agents.set(uri, agent)
    }
    return agent
  }

  _warnOnce(msg) {
    const now = Date.now()
    if (now - this._lastLogAt < LOG_COOLDOWN_MS) return
    this._lastLogAt = now
    try { this.logger?.warn?.('[全局分流] ' + msg) } catch {}
  }

  // 同步、无 await：undici 的 dispatch 要求快速返回，不阻塞事件循环
  dispatch(opts, handler) {
    let target = this.direct
    try {
      const cfg = this._currentConfig()
      let host = ''
      try { host = new URL(opts.origin).hostname.toLowerCase().replace(/^\[|\]$/g, '') } catch { host = '' }

      const nodes = Array.isArray(cfg.nodes) ? cfg.nodes.filter(n => n && n.enabled !== false && n.host) : []
      const rules = Array.isArray(cfg.rules) ? cfg.rules : []
      const defaultNode = nodes.find(n => n.id === cfg.defaultNode) || nodes[0] || null
      const policy = cfg.defaultPolicy || 'direct'

      // host 决策缓存：同一域名连续请求只判断一次
      let hit = this._hostCache.get(host)
      if (hit === undefined) {
        hit = rules.length > 0 && hostMatches(host, rules)
        if (this._hostCache.size >= HOST_CACHE_MAX) this._hostCache.clear()
        this._hostCache.set(host, hit)
      }

      if (hit && defaultNode) {
        target = this.proxyAgent(defaultNode)
      } else if (!hit && policy === 'proxy' && defaultNode) {
        target = this.proxyAgent(defaultNode)
      } else if (!hit && policy === 'block') {
        try { handler.onError(new Error('[全局分流] 已按规则拒绝直连: ' + host)) } catch {}
        return
      }
    } catch (e) {
      this._warnOnce('分流判断失败，本次回退直连：' + (e?.message || e))
      target = this.direct
    }
    return target.dispatch(opts, handler)
  }

  close() {
    const tasks = [this.direct.close()]
    for (const agent of this.agents.values()) { try { tasks.push(agent.close()) } catch {} }
    this.agents.clear()
    return Promise.all(tasks)
  }

  destroy(err) {
    try { this.direct.destroy(err) } catch {}
    for (const agent of this.agents.values()) { try { agent.destroy(err) } catch {} }
    this.agents.clear()
  }
}

export { undici }
