#!/usr/bin/env node
/**
 * 设置页「橙子Pro 中转站」的三条回归判据（离线、fake、零依赖、零网络）。
 *
 * 为什么要有这个文件：三条缺陷都是"单看某一边都正常、拼起来就坏"的类型。
 *
 * - R1 退出登录曾走 GET：`call('logout')` 没传 body → call() 的 `body === undefined`
 *   分支发 GET；而 Host 只给 GET 开放 status / diagnose / media / catalog-check，
 *   其余一律命中 api.js 的兜底分支返回 405「use GET status or POST actions」。
 *   结果：用户看到红字，`service.logout()` 从头到尾没被调用，会话根本没清掉。
 * - R2 设置面板把 i18n key 原样显示：slot 传进来的 `props.t` 属宿主默认命名空间，
 *   本插件的 key 在那里查不到，会原样返回 key（或空串），面板上就是 title / logout /
 *   errorTitle 这些裸 key。
 * - R3 client bundle 的 ModuleLoader id 不等于 npm 包名：Loader 判定"加载了但没注册"，
 *   再用 fallback URL 把同一 bundle 执行第二遍 → `duplicate factory registration`
 *   → web boot 有 entry 未激活 → 渲染进程起不来。
 *
 * 判据怎么跑（全部可复跑，不碰真实会话/真实平台）：
 * 1. Host 半：fake ctx/webServer/fake service 直接调 `src/api.js` 的 `registerRoutes()`，
 *    走真实 handler，断言 GET/POST 的分支与 405 文案。
 * 2. 客户端半（静态）：扫 client.js 里每个 `call('<action>')` 站点，按 call() 的
 *    「有 body 才 POST」契约推导实际 HTTP 方法，再逐条打到真实 handler 上验证。
 * 3. 客户端半（运行时）：stub `window.__ModuleLoader__` 载入真实 client.js 拿到 factory，
 *    再用 stub react 把 Section **真渲染一次**（hooks 可控），检查渲染树里的文案，
 *    而不是把回退逻辑抄一份到测试里自证。
 *
 * 运行：node test/api-method.test.mjs
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import test from 'node:test'

import { registerRoutes } from '../src/api.js'

const root = new URL('..', import.meta.url)
const PREFIX = '/orange-pro/api'
const ORIGIN = 'http://127.0.0.1:57522'

/** Host 侧允许 GET 的动作；其余动作一律必须 POST（见 src/api.js）。 */
const GET_ACTIONS = new Set(['status', 'diagnose', 'media', 'catalog-check'])
/** 用户截图里出现过的裸 key —— 面板上必须永远是译文。 */
const PANEL_KEYS = ['title', 'desc', 'logout', 'errorTitle', 'modelList', 'balanceHint', 'autoSync']

const clientSource = await readFile(new URL('client.js', root), 'utf8')
const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))

// 载入真实 client.js：stub 掉 window.__ModuleLoader__，把 factory 注册截获下来。
// 浏览器里这个文件是普通 <script> 加载（dsh-client-modules 的 loadPageBundle 用
// document.createElement('script')），所以这里也只是"把 window 摆好再执行一遍"。
const registrations = []
globalThis.window = { __ModuleLoader__: { load: registration => registrations.push(registration) } }
await import(new URL('client.js', root).href)

/* ------------------------------------------------------------------ fakes */

function fakeWebServer() {
  const state = { kind: '', path: '', handler: null }
  const webServer = {
    getOrigin: () => ORIGIN,
    register(options) {
      state.kind = options.kind
      state.path = options.path
      state.handler = options.handler
      return () => {}
    },
  }
  return { ctx: { get: name => (name === 'webServer' ? webServer : undefined) }, state }
}

function fakeService() {
  const calls = {
    status: 0,
    logout: 0,
    sendSmsCode: 0,
    loginWithCode: 0,
    loginWithPassword: 0,
    sync: 0,
    setDetectedLocale: 0,
  }
  const service = {
    status: async () => { calls.status += 1; return { loggedIn: true } },
    logout: async () => { calls.logout += 1; return { loggedIn: false } },
    sendSmsCode: async phone => { calls.sendSmsCode += 1; return { sent: true, phone } },
    loginWithCode: async (phone, code) => { calls.loginWithCode += 1; return { loggedIn: true, phone, code } },
    loginWithPassword: async (username, password) => { calls.loginWithPassword += 1; return { loggedIn: true, username, hasPassword: Boolean(password) } },
    sync: async () => { calls.sync += 1; return { models: [], modelCount: 0 } },
    setDetectedLocale: value => { calls.setDetectedLocale += 1; return { locale: value } },
    effectiveConfig: () => ({ providerId: 'orange-pro' }),
    mediaCatalog: () => [],
    keysBundle: async () => ({ keys: {} }),
  }
  return { service, calls }
}

/** 走真实 handler 发一次请求（req 用 Readable 造，res 只收 status/body）。 */
async function request(handler, { method, action, body, headers = {} }) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const req = Object.assign(Readable.from(chunks), {
    method,
    url: `${PREFIX}/${action}`,
    headers: { 'sec-fetch-site': 'same-origin', origin: ORIGIN, ...headers },
  })
  const res = {
    status: 0,
    raw: '',
    writeHead(status) { this.status = status },
    end(chunk) { this.raw = chunk ?? '' },
  }
  await handler(req, res)
  let payload
  try {
    payload = res.raw ? JSON.parse(res.raw) : undefined
  } catch {
    payload = undefined
  }
  return { status: res.status, payload, raw: res.raw }
}

function describe(result) {
  const message = result.payload?.error?.message ?? ''
  return `${result.status}${message ? ` ${message}` : ''}`
}

/**
 * 从 client.js 抽出所有 `call('<action>', …)` 站点，并按 call() 的契约推导 HTTP 方法：
 * 不传 body 时 call() 发 GET，传了 body 才发 POST（见 client.js 的 `body === undefined`）。
 */
function clientCallSites(source) {
  const sites = []
  for (const match of source.matchAll(/\bcall\(\s*'([a-z0-9-]+)'\s*([,)])/g)) {
    sites.push({ action: match[1], method: match[2] === ')' ? 'GET' : 'POST' })
  }
  return sites
}

/* -------------------------------------------------- R1：Host 侧的 GET/POST 契约 */

test('R1 宿主：GET /logout 返回 405（且绝不清会话），POST /logout 才生效', async () => {
  const { ctx, state } = fakeWebServer()
  const { service, calls } = fakeService()
  registerRoutes(ctx, service, undefined, {})
  assert.equal(state.kind, 'prefix', '路由必须以 prefix 方式注册')
  assert.equal(state.path, PREFIX, `路由前缀应为 ${PREFIX}`)

  const get = await request(state.handler, { method: 'GET', action: 'logout' })
  assert.equal(get.status, 405, `GET logout 应是 405，实际 ${describe(get)}`)
  assert.equal(get.payload?.error?.code, 'METHOD')
  assert.match(get.payload?.error?.message ?? '', /use GET status or POST actions/, '405 文案必须与用户看到的红字一致')
  assert.equal(calls.logout, 0, 'GET logout 不能真的清掉用户会话')

  const post = await request(state.handler, { method: 'POST', action: 'logout', body: {} })
  assert.equal(post.status, 200, `POST logout 应是 200，实际 ${describe(post)}`)
  assert.equal(post.payload?.ok, true)
  assert.equal(calls.logout, 1, 'service.logout 必须被调用一次')
})

test('R1 契约：src/api.js 的 GET 白名单与测试常量一致', async () => {
  const apiSource = await readFile(new URL('src/api.js', root), 'utf8')
  for (const action of GET_ACTIONS) {
    assert.ok(apiSource.includes(`action === '${action}'`), `GET 白名单常量多了 src/api.js 里没有的动作：${action}`)
  }
  const getBranches = [...apiSource.matchAll(/req\.method === 'GET' &&[^\n]*action === '([a-z0-9-]+)'/g)].map(match => match[1])
  for (const action of getBranches) {
    assert.ok(GET_ACTIONS.has(action), `src/api.js 新增了 GET 动作 ${action}，但测试白名单没同步`)
  }
  assert.ok(
    apiSource.includes("message: 'use GET status or POST actions'"),
    '兜底 405 文案变了，测试与用户看到的报错会脱节',
  )
})

/* ------------------------------- R1：客户端调用方法必须与 Host 允许的方法一致 */

test('R1 客户端：每个 call() 站点用的 HTTP 方法都被 src/api.js 接受', async () => {
  const { ctx, state } = fakeWebServer()
  const { service } = fakeService()
  registerRoutes(ctx, service, undefined, {})

  const sites = clientCallSites(clientSource)
  const actions = [...new Set(sites.map(site => site.action))].sort()
  assert.deepEqual(actions, ['locale', 'login', 'login-password', 'logout', 'sms-code', 'status', 'sync'], 'call() 站点集合变了，请确认方法一致性')

  const problems = []
  for (const { action, method } of sites) {
    const result = await request(state.handler, {
      method,
      action,
      body: method === 'POST' ? {} : undefined,
    })
    if (result.status === 200) continue
    if (method === 'GET') {
      problems.push(
        `client.js 以 GET 调用 call('${action}') → Host 返回 ${describe(result)}；`
        + `GET 只开放 ${[...GET_ACTIONS].join('/')}，其余动作必须 POST`,
      )
    } else {
      problems.push(`client.js 以 POST 调用 call('${action}') → Host 返回 ${describe(result)}`)
    }
  }
  assert.deepEqual(problems, [], `client.js 与 src/api.js 的方法不一致：\n${problems.join('\n')}`)

  const logout = sites.filter(site => site.action === 'logout')
  assert.equal(logout.length, 1, 'client.js 应只有一处退出登录调用')
  assert.equal(logout[0].method, 'POST', '退出登录必须是 POST（否则会话永远清不掉）')
})

test('R1 契约：call() 仍以 body 是否存在决定 GET/POST', () => {
  assert.match(
    clientSource,
    /body === undefined\s*\n?\s*\? \{ method: 'GET'/,
    'call() 的 GET/POST 分叉变了，上面的方法推导需要同步',
  )
})

/* ---------------------------------------- R3：client bundle id == npm 包名 */

test('R3 客户端：ModuleLoader id 等于 package.json 的 name', () => {
  assert.equal(registrations.length, 1, 'client bundle 只应注册一次')
  assert.equal(registrations[0].id, pkg.name, `bundle id 必须等于包名：实际 "${registrations[0].id}"，期望 "${pkg.name}"`)

  const loader = /window\.__ModuleLoader__\.load\(\{([\s\S]*?)\n\}\)/.exec(clientSource)
  assert.ok(loader, 'client.js 必须调用 window.__ModuleLoader__.load({ ... })')
  const idMatch = /(^|\n)\s*id:\s*(['"])([^'"]+)\2/.exec(loader[1])
  assert.ok(idMatch, 'client.js 必须在 load() 里声明字符串字面量 id')
  assert.equal(idMatch[3], pkg.name, `源码里的 id 也必须等于包名：实际 "${idMatch[3]}"`)
})

/* ------------------------- R2：面板文案（stub react 真渲染一遍 Section） */

/**
 * 最小的 react 替身：createElement 产出可遍历的树，hooks 全部可控。
 * client.js 在 factory 里一次性解构 useState/useEffect/useCallback/useRef，
 * 所以这些函数必须闭包到同一个可变 state 上，才能按场景预设状态。
 */
function makeReact() {
  const hooks = { presets: [], index: 0 }
  const React = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      const preset = hooks.presets[hooks.index]
      hooks.index += 1
      return [preset === undefined ? initial : preset, () => {}]
    },
    useEffect() {},
    useCallback(fn) { return fn },
    useRef(value) { return { current: value } },
  }
  return { React, hooks }
}

/**
 * @param {{ withLocale?: boolean }} options
 * withLocale=true 时提供假的 locale 服务：register 收下词典，bind(NS) 返回带 `NS:` 前缀的
 * 翻译器 —— 这样能证明面板文案真的复用了"导航标签那一个"命名空间绑定，而不是另起一套。
 */
function loadPlugin({ withLocale = true } = {}) {
  const { React, hooks } = makeReact()
  const plugin = registrations[0].factory(specifier => {
    assert.equal(specifier, 'react', `client bundle 只应 require('react')，实际 require('${specifier}')`)
    return React
  })

  const captured = { section: null, manifest: null, dict: null, boundNs: null }
  const dicts = {}
  // 假的 locale 服务：register 收下 { 语种: 词条 } 的词典；bind(NS) 按当前 <html lang>
  // 返回翻译器，并加一个 `NS:` 前缀，用来证明面板文案真的复用了这个绑定翻译器。
  const langOf = () => String(globalThis.document?.documentElement?.lang ?? 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh'
  const locale = withLocale
    ? {
        register(ns, dictionary) { dicts[ns] = dictionary; return () => {} },
        bind(ns) {
          captured.boundNs = ns
          return key => {
            const text = dicts[ns]?.[langOf()]?.[key]
            return typeof text === 'string' ? `NS:${text}` : key
          }
        },
      }
    : undefined

  const ctx = {
    get: name => (name === 'locale' ? locale : undefined),
    effect: fn => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    slots: {
      inject(name, fn) {
        assert.equal(name, 'settings.section')
        return fn()
      },
      register(manifest, component) {
        captured.manifest = manifest
        captured.section = component
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  captured.dict = dicts['orange-pro'] ?? null
  return { plugin, hooks, captured }
}

/** 渲染一次 Section 并收集渲染树上的文案（样式块不算文案）。 */
function renderSection(harness, props, presets = []) {
  harness.hooks.presets = presets
  harness.hooks.index = 0
  return harness.captured.section(props)
}

function collectText(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const child of node) collectText(child, out); return out }
  if (typeof node === 'object') {
    if (node.type === 'style') return out // 样式表里有 .op-title 这类 CSS 类名，不算面板文案
    if (Array.isArray(node.children)) for (const child of node.children) collectText(child, out)
  }
  return out
}

const LOGGED_IN_STATUS = {
  loggedIn: true,
  account: { phone: '13800000000', nickname: '橙子', balanceCny: 12.5 },
  modelCount: 2,
  groupCount: 1,
  lastSyncAt: null,
  autoSync: true,
  models: [{ id: 'model-one', name: 'Model One', free: true }],
  contextSafetyFactor: 1,
  compat: { enabled: false },
}

/** 已登录 + 有加载错误：一次性把 title/desc/logout/errorTitle/modelList/balanceHint/autoSync 全渲染出来。 */
const LOGGED_IN_PRESETS = [LOGGED_IN_STATUS, 'boom']

function assertNoRawKeys(strings, dict, scenario) {
  const joined = strings.join('\n')
  const exact = strings.filter(text => Object.prototype.hasOwnProperty.call(dict, text))
  assert.deepEqual(exact, [], `${scenario} 面板上出现裸 i18n key（整段文案）：${exact.join(' / ')}`)
  for (const key of PANEL_KEYS) {
    const re = new RegExp(`(^|[^A-Za-z0-9_])${key}([^A-Za-z0-9_]|$)`)
    assert.ok(!re.test(joined), `${scenario} 面板上出现裸 key「${key}」`)
  }
}

test('R2 面板：props.t 缺失时回退到 NS 绑定翻译器（导航标签用的同一个）', () => {
  globalThis.document = { documentElement: { lang: 'zh-CN' } }
  const harness = loadPlugin()
  assert.ok(harness.captured.dict, 'locale.register 必须收到本插件词典')
  // 导航标签先自证：它必须走 NS 绑定翻译器（面板要复用"同一个"翻译器）。
  assert.equal(
    harness.captured.manifest.label(),
    `NS:${harness.captured.dict.zh.nav}`,
    '导航标签必须走 NS 绑定翻译器',
  )
  assert.equal(harness.captured.boundNs, 'orange-pro', '必须用本插件命名空间绑定翻译器')
  assert.equal(harness.captured.dict.zh.logout, '退出登录', '词典中文条目缺失')

  const strings = collectText(renderSection(harness, {}, LOGGED_IN_PRESETS))
  assertNoRawKeys(strings, harness.captured.dict.zh, 'props.t 缺失时')
  assert.ok(strings.includes(`NS:${harness.captured.dict.zh.title}`), 'props.t 缺失时应走 NS 绑定翻译器')
  assert.ok(strings.includes(`NS:${harness.captured.dict.zh.logout}`), '退出登录按钮文案缺失')
})

test('R2 面板：props.t 原样返回 key 时不得显示裸 key', () => {
  globalThis.document = { documentElement: { lang: 'zh-CN' } }
  const harness = loadPlugin()
  const dict = harness.captured.dict.zh
  const strings = collectText(renderSection(harness, { t: key => key }, LOGGED_IN_PRESETS))

  assertNoRawKeys(strings, dict, 'props.t 返回裸 key 时')
  // errorTitle 这类会和错误正文拼在一起（"操作失败: xxx"），所以按包含判断。
  const joined = strings.join('\n')
  for (const key of PANEL_KEYS) {
    assert.ok(joined.includes(`NS:${dict[key]}`), `「${key}」没有回退到本插件词典，期望 NS:${dict[key]}`)
  }
})

test('R2 面板：props.t 返回空串时不得显示空白 key', () => {
  globalThis.document = { documentElement: { lang: 'zh-CN' } }
  const harness = loadPlugin()
  const dict = harness.captured.dict.zh
  const strings = collectText(renderSection(harness, { t: () => '' }, LOGGED_IN_PRESETS))

  assertNoRawKeys(strings, dict, 'props.t 返回空串时')
  assert.ok(strings.includes(`NS:${dict.logout}`), 'props.t 返回空串时应回退本插件词典')
})

test('R2 面板：宿主翻译器可用时以宿主译文为准（不被插件覆盖）', () => {
  globalThis.document = { documentElement: { lang: 'zh-CN' } }
  const harness = loadPlugin()
  const strings = collectText(renderSection(harness, { t: key => `T:${key}` }, LOGGED_IN_PRESETS))

  assert.ok(strings.includes('T:title'), '宿主已经给出译文时不应被本插件覆盖')
  assert.ok(strings.includes('T:logout'))
})

test('R2 面板：没有 locale 服务时回退到本地 DICT（中文）', () => {
  globalThis.document = { documentElement: { lang: 'zh-CN' } }
  // 旧版 DSH 的 locale 服务可能没有 bind：此时只能靠本插件自己的 DICT。
  const harness = loadPlugin({ withLocale: false })
  const strings = collectText(renderSection(harness, { t: key => key }, LOGGED_IN_PRESETS))

  assert.ok(strings.includes('橙子Pro 中转站'), '没有 locale 服务时应回退本地中文词典')
  assert.ok(strings.includes('退出登录'), '退出登录按钮应回退本地中文词典')
  assert.ok(!strings.some(text => text.startsWith('NS:')), '没有 locale.bind 时不应出现 NS: 前缀')
  for (const key of PANEL_KEYS) {
    assert.ok(!strings.includes(key), `「${key}」仍然是裸 key`)
  }
})

test('R2 面板：界面语言为英文时回退到 DICT.en', () => {
  globalThis.document = { documentElement: { lang: 'en-US' } }
  const harness = loadPlugin({ withLocale: false })
  const strings = collectText(renderSection(harness, { t: key => key }, LOGGED_IN_PRESETS))

  assert.ok(strings.includes('Orange Pro Relay'), '英文界面应回退到 DICT.en')
  assert.ok(strings.includes('Sign out'), '英文界面的退出登录文案缺失')
})

test('R2 词条：locale/*.json 只保留插件管理页 meta，且 meta 未被改成裸 key', async () => {
  for (const lang of ['zh', 'en']) {
    const json = JSON.parse(await readFile(new URL(`locale/${lang}.json`, root), 'utf8'))
    assert.ok(json.meta, `locale/${lang}.json 缺少 meta`)
    assert.ok(json.meta.title && json.meta.title !== 'title', `locale/${lang}.json 的 meta.title 不能是裸 key`)
    assert.ok(json.meta.description, `locale/${lang}.json 缺少 meta.description`)
    assert.equal(Object.keys(json).length, 1, `locale/${lang}.json 仍应只有 meta（UI 词条走 locale.register）`)
  }
})
