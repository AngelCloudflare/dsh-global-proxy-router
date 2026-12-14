// 原生面板视图（v2）：在 dsh-go 手机原生界面配置分流规则与节点。
// 数据从 config（volatile）读，通过 bind 绑定；操作通过 action id 回到 index.js。
export function panelView(state) {
  const cfg = state.cfg || {}
  const children = []

  // 状态与启停
  children.push({ type: 'stack', children: [
    { type: 'metric', label: '当前状态', value: { $: 'data.statusText' }, tone: { $: 'data.statusTone' } },
    { type: 'actions', items: [
      { label: '启用分流', icon: 'play', action: 'enable' },
      { label: '停用', icon: 'stop', action: 'disable' },
    ] },
  ] })

  // 规则区
  if (state.form === 'rule') {
    children.push({ type: 'form', submit: 'rule-save', submitLabel: '保存规则', children: [
      { type: 'select', label: '匹配方式', bind: 'data.form.type', options: [
        { label: '域名后缀', value: 'domain' },
        { label: '精确域名', value: 'exact' },
        { label: '精确IP', value: 'ip' },
        { label: 'IP网段', value: 'cidr' },
        { label: '正则', value: 'regex' },
      ] },
      { type: 'textField', label: '匹配内容', bind: 'data.form.value', placeholder: '如 github.com 或 10.0.0.0/8', required: true },
      { type: 'toggle', label: '启用', bind: 'data.form.enabled' },
    ] })
    children.push({ type: 'actions', items: [{ label: '取消', icon: 'clear', action: 'form-cancel' }] })
  } else {
    const ruleRows = (cfg.rules || []).map((r, i) => [
      r.type || 'domain', r.value || '', r.enabled === false ? '停用' : '启用', String(i),
    ])
    children.push({ type: 'stack', children: [
      { type: 'text', text: '分流规则', style: { size: 'title', weight: 'bold' } },
      ruleRows.length
        ? { type: 'table', columns: ['方式', '内容', '状态', '序号'], rows: ruleRows }
        : { type: 'callout', tone: 'info', text: '还没有规则，点下方添加' },
      { type: 'actions', items: [
        { label: '添加规则', icon: 'add', action: 'rule-add', style: 'primary' },
        ...(cfg.rules || []).slice(0, 3).map((r, i) => ({ label: `删${i + 1}`, icon: 'delete', action: 'rule-delete', args: { index: i } })),
      ] },
    ] })
  }

  // 节点区
  if (state.form === 'node') {
    children.push({ type: 'form', submit: 'node-save', submitLabel: '保存节点', children: [
      { type: 'textField', label: '名称', bind: 'data.form.name', placeholder: '我的代理' },
      { type: 'textField', label: '地址', bind: 'data.form.host', placeholder: '192.168.1.100', required: true },
      { type: 'number', label: '端口', bind: 'data.form.port', min: 1, max: 65535, step: 1 },
      { type: 'select', label: '协议', bind: 'data.form.protocol', options: [
        { label: 'socks5', value: 'socks5' },
        { label: 'http', value: 'http' },
        { label: 'https', value: 'https' },
      ] },
      { type: 'textField', label: '用户名(可选)', bind: 'data.form.user' },
      { type: 'textField', label: '密码(可选)', bind: 'data.form.pass' },
    ] })
    children.push({ type: 'actions', items: [{ label: '取消', icon: 'clear', action: 'form-cancel' }] })
  } else {
    const nodeRows = (cfg.nodes || []).map((n, i) => [
      n.name || '(未命名)', `${n.host || ''}:${n.port || ''}`, n.enabled === false ? '停用' : '启用', String(i),
    ])
    children.push({ type: 'stack', children: [
      { type: 'text', text: '代理节点', style: { size: 'title', weight: 'bold' } },
      nodeRows.length
        ? { type: 'table', columns: ['名称', '地址', '状态', '序号'], rows: nodeRows }
        : { type: 'callout', tone: 'info', text: '还没有节点' },
      { type: 'actions', items: [
        { label: '添加节点', icon: 'add', action: 'node-add', style: 'primary' },
        ...(cfg.nodes || []).slice(0, 3).map((n, i) => ({ label: `删${i + 1}`, icon: 'delete', action: 'node-delete', args: { index: i } })),
      ] },
    ] })
  }

  // 默认策略
  children.push({ type: 'stack', children: [
    { type: 'select', label: '未命中时', bind: 'data.defaultPolicy', options: [
      { label: '直连', value: 'direct' },
      { label: '走代理', value: 'proxy' },
      { label: '拒绝', value: 'block' },
    ], onChange: 'policy-change' },
  ] })

  return { v: 2, type: 'stack', title: '全局分流代理', children }
}

export function panelData(state) {
  const cfg = state.cfg || {}
  return {
    form: state.formData || {},
    statusText: cfg.enabled === false ? '已停用' : '分流中',
    statusTone: cfg.enabled === false ? 'warn' : 'good',
    defaultPolicy: cfg.defaultPolicy || 'direct',
  }
}
