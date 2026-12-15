// 全局分流代理插件：网络层按域名/IP/正则分流 + dsh-go 原生配置面板。
import z from '@deepseek-ai/schemastery'
import { RoutingDispatcher, undici, hostMatches } from './lib/router.js'
import { panelView, panelData } from './lib/view.js'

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
    protocol: z.string().default('socks5')
      .description('代理协议：socks5、http 或 https'),
    user: z.string().default('')
      .description('代理用户名（可选，代理需要认证时填）'),
    pass: z.string().default('')
      .description('代理密码（可选）'),
    enabled: z.boolean().default(true)
      .description('这个节点是否启用'),
  })).description('代理节点：走代理时用哪个服务器')
    .default([
      { id: 'n1', name: '示例代理', host: '', port: 7895, protocol: 'socks5', user: '', pass: '', enabled: true },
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
const WRITE = Symbol.for('cosmokit.volatile.write')

function readField(v, fallback) {
  if (v === undefined || v === null) return fallback
  if (typeof v === 'object' && typeof v.get === 'function') {
    try { const r = v.get(); return r === undefined ? fallback : r } catch { return fallback }
  }
  return v
}

function snapshotArray(v) {
  const raw = readField(v, [])
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) out.push(item && typeof item === 'object' ? { ...item } : item)
  return out
}

// 基于现有节点编号生成下一个不冲突的 id（n1、n2、…）
function nextNodeId(nodes) {
  let max = 0
  for (const n of nodes || []) {
    const m = /^n(\d+)$/.exec(String(n && n.id || ''))
    if (m) max = Math.max(max, parseInt(m[1], 10))
  }
  return 'n' + (max + 1)
}

export function apply(ctx, config) {
  const logger = ctx.logger

  // 配置快照：dispatcher 与面板共用；enabled=false 时返回空配置（全直连）
  const configRef = () => {
    const enabled = readField(config.enabled, true)
    if (enabled === false) return { enabled: false, nodes: [], rules: [], defaultPolicy: 'direct', defaultNode: '' }
    return {
      enabled: true,
      nodes: snapshotArray(config.nodes),
      rules: snapshotArray(config.rules),
      defaultPolicy: String(readField(config.defaultPolicy, 'direct') || 'direct'),
      defaultNode: String(readField(config.defaultNode, 'n1') || 'n1'),
    }
  }

  // 面板交互状态（内存）
  const panel = { form: null, formData: {} }

  // 持久化：以 configRef() 的完整配置为基准做变更，避免字段丢失。
  // 优先 configEditor（落盘 + volatile in-place 更新），否则回退内存 volatile 写。
  async function persistConfig(mutate) {
    const base = configRef()
    const next = mutate(base)
    if (!next || typeof next !== 'object') return
    const editor = ctx.get?.('configEditor')
    const entry = ctx.fiber?.entry
    if (editor && entry) {
      await editor.edit(entry, (current) => ({ ...(current && typeof current === 'object' ? current : {}), ...next }))
      return
    }
    for (const [k, v] of Object.entries(next)) {
      if (config[k] && typeof config[k] === 'object' && WRITE in config[k]) {
        config[k][WRITE](v)
      }
    }
  }

  // 安装全局分流 dispatcher（总是装，configRef 动态决定是否分流）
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
    try { if (undici.getGlobalDispatcher() === rec.router) undici.setGlobalDispatcher(rec.previous) } catch {}
    try { await rec.router.close() } catch {}
    routerByCtx.delete(ctx)
    logger?.info?.('[全局分流] 已恢复原来的网络设置')
  })

  // dsh-go 原生配置面板
  ctx.inject(['dshGo'], (dgo) => {
    const refresh = { type: 'refresh', id: 'proxy' }
    const toast = (text) => ({ toast: text })

    dgo.dshGo.panel('proxy', {
      view: () => panelView({ cfg: configRef(), form: panel.form, formData: panel.formData }),
      data: (scope, emit) => {
        emit(panelData({ cfg: configRef(), form: panel.form, formData: panel.formData }))
        return () => {}
      },
      actions: {
        'enable': async () => {
          await persistConfig((base) => ({ ...base, enabled: true }))
          return [toast('已启用分流'), refresh]
        },
        'disable': async () => {
          await persistConfig((base) => ({ ...base, enabled: false }))
          return [toast('已停用，全部直连'), refresh]
        },

        'rule-add': () => {
          panel.form = 'rule'
          panel.formData = { type: 'domain', value: '', enabled: true }
          return [refresh]
        },
        'rule-save': async (scope, event) => {
          const v = (event && event.value && event.value.values) || {}
          const value = String(v.value || '').trim()
          if (!value) return [toast('请填匹配内容')]
          const rule = { type: v.type || 'domain', value, enabled: v.enabled !== false }
          await persistConfig((base) => ({ ...base, rules: [...(base.rules || []), rule] }))
          panel.form = null
          panel.formData = {}
          return [toast('规则已添加'), refresh]
        },
        'rule-delete': async (scope, event) => {
          const index = Number(event && event.value && event.value.index)
          const cur = configRef()
          if (!Number.isInteger(index) || index < 0 || index >= (cur.rules || []).length) {
            return [toast('该规则已不存在')]
          }
          await persistConfig((base) => {
            const rules = (base.rules || []).slice()
            rules.splice(index, 1)
            return { ...base, rules }
          })
          return [toast('规则已删除'), refresh]
        },
        'form-cancel': () => {
          panel.form = null
          panel.formData = {}
          return [refresh]
        },

        'node-add': () => {
          panel.form = 'node'
          panel.formData = { name: '', host: '', port: 7895, protocol: 'socks5', user: '', pass: '', enabled: true }
          return [refresh]
        },
        'node-save': async (scope, event) => {
          const v = (event && event.value && event.value.values) || {}
          const host = String(v.host || '').trim()
          const port = Number(v.port)
          if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return [toast('请填有效的地址和端口')]
          const node = {
            id: nextNodeId(configRef().nodes),
            name: String(v.name || '').trim() || host,
            host, port,
            protocol: ['socks5', 'http', 'https'].includes(v.protocol) ? v.protocol : 'socks5',
            user: String(v.user || ''),
            pass: String(v.pass || ''),
            enabled: true,
          }
          await persistConfig((base) => ({ ...base, nodes: [...(base.nodes || []), node] }))
          panel.form = null
          panel.formData = {}
          return [toast('节点已添加'), refresh]
        },
        'node-delete': async (scope, event) => {
          const index = Number(event && event.value && event.value.index)
          const cur = configRef()
          if (!Number.isInteger(index) || index < 0 || index >= (cur.nodes || []).length) {
            return [toast('该节点已不存在')]
          }
          await persistConfig((base) => {
            const nodes = (base.nodes || []).slice()
            const removed = nodes.splice(index, 1)[0]
            let defaultNode = base.defaultNode
            if (removed && removed.id === defaultNode) {
              defaultNode = nodes.length ? nodes[0].id : 'n1'
            }
            return { ...base, nodes, defaultNode }
          })
          return [toast('节点已删除'), refresh]
        },

        'policy-change': async (scope, event) => {
          const raw = event && event.value
          const val = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' ? (raw.value ?? raw.policy) : undefined)
          if (!['direct', 'proxy', 'block'].includes(val)) return []
          await persistConfig((base) => ({ ...base, defaultPolicy: val }))
          return [refresh]
        },
      },
    })
  })
}

export function wouldProxy(host, rules) {
  return hostMatches(host, rules)
}
