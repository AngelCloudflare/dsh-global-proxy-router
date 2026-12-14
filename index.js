// 全局分流代理插件。
// 在网络层按域名/IP 规则分流：命中走 socks5，其余直连。所有 fetch 自动生效。
import z from '@deepseek-ai/schemastery'
import { RoutingDispatcher, undici, hostMatches } from './lib/router.js'

export const name = 'global-proxy-router'

export const Config = z.object({
  enabled: z.boolean().default(true)
    .description('总开关：关闭后不装分流，全部走直连')
    .volatile(),

  nodes: z.array(z.object({
    id: z.string().default('n1')
      .description('节点编号（规则里用它引用）'),
    name: z.string().default('')
      .description('节点名字，随便起，方便自己认'),
    host: z.string().default('')
      .description('代理服务器地址，例如 192.168.1.100（请填你自己的）'),
    port: z.number().default(7895)
      .description('代理端口，例如 7895'),
    socks: z.string().default('socks5')
      .description('协议：socks5 或 socks4'),
    enabled: z.boolean().default(true)
      .description('这个节点是否启用'),
  })).description('代理节点：走代理时用哪个服务器')
    .default([
      { id: 'n1', name: '示例代理', host: '', port: 7895, socks: 'socks5', enabled: true },
    ])
    .volatile(),

  rules: z.array(z.object({
    type: z.string().default('domain')
      .description('匹配方式：domain=域名后缀（含子域）、exact=精确域名、ip=精确IP、cidr=IP网段、regex=正则表达式'),
    value: z.string().default('')
      .description('要匹配的内容，例如 github.com 或 10.0.0.0/8 或正则 \\.google\\.(com|com\\.cn)$'),
    enabled: z.boolean().default(true)
      .description('这条规则是否启用'),
  })).description('分流规则：命中的走代理，其余直连')
    .default([
      { type: 'domain', value: 'github.com', enabled: true },
      { type: 'domain', value: 'vaaya.ai', enabled: true },
      { type: 'domain', value: 'openai.com', enabled: true },
      { type: 'domain', value: 'anthropic.com', enabled: true },
      { type: 'domain', value: 'google.com', enabled: true },
    ])
    .volatile(),

  defaultPolicy: z.string().default('direct')
    .description('没命中任何规则时的处理：direct=直连、proxy=走代理、block=拒绝')
    .volatile(),

  defaultNode: z.string().default('n1')
    .description('默认走哪个节点，填节点的编号')
    .volatile(),
})

const routerByCtx = new WeakMap()

// volatile 字段是 ref：有 .get() 取实时值，否则按普通值
function readField(v, fallback) {
  if (v === undefined || v === null) return fallback
  if (typeof v === 'object' && typeof v.get === 'function') {
    try {
      const r = v.get()
      return r === undefined ? fallback : r
    } catch {
      return fallback
    }
  }
  return v
}

// 浅拷贝数组及元素（volatile 的 .get() 已返回普通值，无需深拷贝，降低开销）
function snapshotArray(v) {
  const raw = readField(v, [])
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    out.push(item && typeof item === 'object' ? { ...item } : item)
  }
  return out
}

export function apply(ctx, config) {
  const logger = ctx.logger

  const configRef = () => ({
    enabled: readField(config.enabled, true),
    nodes: snapshotArray(config.nodes),
    rules: snapshotArray(config.rules),
    defaultPolicy: String(readField(config.defaultPolicy, 'direct') || 'direct'),
    defaultNode: String(readField(config.defaultNode, 'n1') || 'n1'),
  })

  if (readField(config.enabled, true) === false) {
    logger?.info?.('[全局分流] 已禁用')
    return
  }

  const previous = undici.getGlobalDispatcher()
  const router = new RoutingDispatcher(configRef, logger)
  undici.setGlobalDispatcher(router)
  routerByCtx.set(ctx, { router, previous })

  const snap = configRef()
  logger?.info?.('[全局分流] 已启用：' + snap.rules.length + ' 条规则、' +
    snap.nodes.length + ' 个节点、未命中默认=' + snap.defaultPolicy)

  ctx.effect(() => async () => {
    const rec = routerByCtx.get(ctx)
    if (!rec) return
    try {
      if (undici.getGlobalDispatcher() === rec.router) undici.setGlobalDispatcher(rec.previous)
    } catch {}
    try { await rec.router.close() } catch {}
    routerByCtx.delete(ctx)
    logger?.info?.('[全局分流] 已恢复原来的网络设置')
  })
}

// 供调试：判断某域名是否走代理
export function wouldProxy(host, rules) {
  return hostMatches(host, rules)
}
