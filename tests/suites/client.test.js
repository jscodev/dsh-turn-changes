/**
 * Browser half: the bundle envelope the shell loads, the seat the card registers
 * into, and the field model the card renders — checked against the server half's
 * own schema so a switch cannot exist on one side only.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Config } from '../../lib/index.js'

const CLIENT = fileURLToPath(new URL('../../lib/client.js', import.meta.url))

/** Minimal `react` the bundle's `require` resolves; nothing renders in these tests. */
const react = {
  createElement: () => null,
  useState: () => [undefined, () => {}],
  useEffect: () => {},
}

/** The automatic JSX runtime the bundle's compiled markup calls. */
const jsxRuntime = {
  jsx: () => null,
  jsxs: () => null,
  Fragment: 'Fragment',
}

/** Run the browser bundle the way the shell does: inside the module loader. */
function loadClient(runtime = { react, jsxRuntime }) {
  const source = readFileSync(CLIENT, 'utf8')
  const loaded = []
  // Compiled in this realm, so the module's objects belong to the same prototypes
  // as the assertions below; a regenerated `vm` context would make every deep
  // comparison fail on realm identity instead of on content.
  const run = new Function('window', source)
  run({ __ModuleLoader__: { load: entry => loaded.push(entry) } })
  assert.equal(loaded.length, 1, 'the bundle registers exactly one module')
  const [entry] = loaded
  return { entry, exports: entry.factory(specifier => {
    const stub = { react: runtime.react, 'react/jsx-runtime': runtime.jsxRuntime }[specifier]
    assert.ok(stub, `the bundle requires only served modules, got ${specifier}`)
    return stub
  }) }
}

/**
 * A minimal synchronous renderer for the compiled card: function components
 * expand into element nodes, hooks keep per-path state, effects commit after a
 * render and re-render while their state updates make the tree dirty.
 */
function createRenderRuntime() {
  let rootElement = null
  let tree = null
  let rendering = false
  let dirty = false
  let current = null
  const store = new Map()
  const pendingEffects = []

  const makeElement = (type, props, children, key) => ({
    type,
    props: { ...(props ?? {}) },
    children: children !== undefined ? children : (props ?? {}).children,
    key: key ?? props?.key,
  })

  const reactRuntime = {
    createElement(type, props, ...children) {
      return makeElement(type, props, children.length > 0 ? children : undefined)
    },
    useState(initial) {
      const ctx = current
      const index = ctx.hook++
      if (!(index in ctx.states)) {
        ctx.states[index] = typeof initial === 'function' ? initial() : initial
      }
      const set = value => {
        const previous = ctx.states[index]
        const next = typeof value === 'function' ? value(previous) : value
        if (Object.is(next, previous)) return
        ctx.states[index] = next
        if (rendering) {
          dirty = true
        } else {
          renderRoot()
        }
      }
      return [ctx.states[index], set]
    },
    useEffect(effect, deps) {
      const ctx = current
      const index = ctx.hook++
      const previous = ctx.effects[index]
      const changed = previous === undefined
        || deps === undefined
        || previous.deps === undefined
        || deps.length !== previous.deps.length
        || deps.some((dep, at) => !Object.is(dep, previous.deps[at]))
      if (!changed) return
      ctx.pending.push({ index, effect, deps, previous })
    },
  }

  const jsx = (type, props, key) => makeElement(type, props, undefined, key)
  const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' }

  const renderNode = (node, path) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) {
      const out = []
      node.forEach((child, at) => {
        const key = child !== null && typeof child === 'object' ? child.key : undefined
        const childPath = `${path}.${at}${key !== undefined ? `:${key}` : ''}`
        const rendered = renderNode(child, childPath)
        if (rendered !== null) out.push(rendered)
      })
      return out
    }
    if (node.type === 'Fragment') return renderNode(node.children, path)
    if (typeof node.type === 'function') {
      const nodePath = node.key !== undefined ? `${path}:${node.key}` : path
      let ctx = store.get(nodePath)
      if (ctx === undefined) {
        ctx = { states: [], effects: [], pending: [], hook: 0 }
        store.set(nodePath, ctx)
      }
      ctx.pending = []
      ctx.hook = 0
      const previous = current
      current = ctx
      let output
      try {
        output = node.type(node.props)
      } finally {
        current = previous
      }
      if (ctx.pending.length > 0) {
        for (const item of ctx.pending) pendingEffects.push({ ctx, item })
      }
      return renderNode(output, nodePath)
    }
    const children = node.children === undefined
      ? []
      : (Array.isArray(node.children) ? node.children : [node.children])
    const rendered = []
    children.forEach((child, at) => {
      const key = child !== null && typeof child === 'object' ? child.key : undefined
      const childPath = `${path}.${at}${key !== undefined ? `:${key}` : ''}`
      const value = renderNode(child, childPath)
      if (Array.isArray(value)) rendered.push(...value)
      else if (value !== null) rendered.push(value)
    })
    return { tag: node.type, props: node.props, children: rendered }
  }

  const renderRoot = () => {
    if (rootElement === null || rendering) return
    rendering = true
    try {
      do {
        dirty = false
        pendingEffects.length = 0
        tree = renderNode(rootElement, 'root')
        const effects = pendingEffects.splice(0)
        for (const { ctx, item } of effects) {
          if (item.previous?.cleanup !== undefined) item.previous.cleanup()
          const cleanup = item.effect()
          ctx.effects[item.index] = {
            deps: item.deps,
            cleanup: typeof cleanup === 'function' ? cleanup : undefined,
          }
        }
      } while (dirty)
    } finally {
      rendering = false
    }
  }

  return {
    react: reactRuntime,
    jsxRuntime,
    mount(component, props) {
      store.clear()
      rootElement = reactRuntime.createElement(component, props)
      renderRoot()
      return tree
    },
    rerender() {
      renderRoot()
    },
    unmount() {
      for (const ctx of store.values()) {
        for (const effect of ctx.effects) {
          if (effect?.cleanup !== undefined) effect.cleanup()
        }
      }
      store.clear()
      rootElement = null
      tree = null
    },
    get tree() {
      return tree
    },
  }
}

/** Flatten a rendered tree into element nodes in document order. */
function nodesOf(tree) {
  const out = []
  const walk = node => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (typeof node === 'string') return
    out.push(node)
    for (const child of node.children) walk(child)
  }
  walk(tree)
  return out
}

/** All text in a rendered tree, in document order. */
function textOf(tree) {
  const parts = []
  const walk = node => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (typeof node === 'string') {
      parts.push(node)
      return
    }
    for (const child of node.children) walk(child)
  }
  walk(tree)
  return parts.join('|')
}

/** Mount the registered settings card against a controllable host form. */
function renderCard(options = {}) {
  const runtime = createRenderRuntime()
  const { exports } = loadClient({ react: runtime.react, jsxRuntime: runtime.jsxRuntime })
  const listeners = new Set()
  const calls = {
    boundId: undefined,
    bindNamespace: undefined,
    mutate: [],
    subscribes: 0,
    unsubscribes: 0,
    component: undefined,
  }
  let snapshot = options.snapshot ?? snapshotOf()
  const form = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      calls.subscribes += 1
      listeners.add(listener)
      return () => {
        calls.unsubscribes += 1
        listeners.delete(listener)
      }
    },
    mutate: async (ops, revision) => {
      calls.mutate.push({ ops, revision })
      return options.mutate === undefined ? true : options.mutate(ops, revision)
    },
    set: async () => true,
    unset: async () => true,
  }
  const ctx = {
    slots: {
      inject: (_name, callback) => {
        callback()
        return () => {}
      },
      register: (_options, component) => {
        calls.component = component
        return () => {}
      },
    },
    configForms: {
      get: id => {
        calls.boundId = id
        if (options.unavailable === true) throw new Error('no such entry')
        return form
      },
    },
    locale: {
      register: () => {},
      bind: namespace => {
        calls.bindNamespace = namespace
        return key => (options.translate ? options.translate(key) : key)
      },
    },
    effect: callback => callback(),
  }
  exports.apply(ctx)
  assert.equal(typeof calls.component, 'function', 'apply registered the card component')
  runtime.mount(calls.component, { view: options.view ?? 'page' })
  return {
    exports,
    runtime,
    calls,
    form,
    get tree() {
      return runtime.tree
    },
    setSnapshot(next) {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
  }
}

/** A context that records what the client half registers. */
function fakeContext(snapshot) {
  const calls = { locale: [], seats: [], registers: [] }
  const form = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    mutate: async ops => (calls.mutate = ops, true),
    set: async () => true,
    unset: async () => true,
  }
  const ctx = {
    slots: {
      inject(name, callback) {
        calls.seats.push(name)
        callback()
        return () => {}
      },
      register(options, component) {
        calls.registers.push({ options, component })
        return () => {}
      },
    },
    configForms: { get: id => (calls.namespace = id, form) },
    locale: {
      register: (namespace, dictionaries) => calls.locale.push({ namespace, dictionaries }),
      bind: () => key => key,
    },
    effect(callback) {
      callback()
    },
  }
  return { ctx, calls }
}

/** A ready snapshot of the shipped defaults. */
function snapshotOf(extra = {}) {
  return {
    status: 'ready',
    value: Config({}),
    base: Config({}),
    user: undefined,
    revision: 1,
    writable: true,
    ...extra,
  }
}

test('the bundle carries the module-loader envelope the shell reads', () => {
  const source = readFileSync(CLIENT, 'utf8')
  assert.match(source, /^window\.__ModuleLoader__\.load\(\{ id: "dsh-turn-changes", factory: \(require\) => \{/)
  assert.match(source, /return module\.exports \} \}\);\s*$/)
  assert.doesNotMatch(source, /\bimport\s*\(/, 'no dynamic import survives bundling')
})

test('the manifest asks the shell only for the web platform', () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'))
  assert.deepEqual(pkg.dsh.client, { platform: 'web', inject: [] })
  assert.equal(pkg.exports['./client'], './lib/client.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
})

test('the client half declares the services it needs and registers its copy', () => {
  const { exports } = loadClient()
  assert.deepEqual([...exports.inject], ['slots', 'configForms', 'locale'])
  assert.equal(typeof exports.apply, 'function')
  const { ctx, calls } = fakeContext(snapshotOf())
  exports.apply(ctx)
  assert.deepEqual(calls.seats, ['plugins.bundle.config'])
  assert.equal(calls.locale.length, 1)
  const [registered] = calls.locale
  assert.equal(registered.namespace, 'turn-changes')
  assert.deepEqual(Object.keys(registered.dictionaries).sort(), ['en', 'zh'])
  assert.deepEqual(Object.keys(registered.dictionaries.zh).sort(), Object.keys(registered.dictionaries.en).sort())
})

test('the card seats at the bundle seat under this package name', () => {
  const { exports } = loadClient()
  const { ctx, calls } = fakeContext(snapshotOf())
  exports.apply(ctx)
  const [register] = calls.registers
  assert.equal(register.options.name, 'plugins.bundle.config')
  assert.equal(register.options.key, 'dsh-turn-changes', 'the seat is keyed by the package name')
  assert.equal(typeof register.component, 'function')
  assert.equal(register.options.label(), 'card.label', 'the seat label follows the active locale')
})

test('the card binds the profile entry id the patch declares', () => {
  const { exports } = loadClient()
  const asked = []
  const form = { getSnapshot: () => snapshotOf() }
  assert.equal(exports.NAMESPACE, 'turn-changes')
  assert.equal(exports.formFor({ get: id => (asked.push(id), form) }), form)
  assert.equal(exports.formFor({ get: id => (asked.push(id), form) }, 'other-entry'), form)
  assert.deepEqual(asked, ['turn-changes', 'other-entry'])
  assert.equal(exports.formFor({ get: () => { throw new Error('no such entry') } }), undefined)
})

test('client effects carry labels and hand back their cleanups', () => {
  const { exports } = loadClient()
  const labels = []
  const returned = []
  const called = []
  const ctx = {
    slots: {
      inject: (_name, callback) => { callback(); return () => called.push('slot') },
      register: () => () => called.push('register'),
    },
    configForms: { get: () => ({ getSnapshot: () => snapshotOf(), subscribe: () => () => {} }) },
    locale: { register: () => () => called.push('locale'), bind: () => key => key },
    effect(callback, label) {
      labels.push(label)
      const cleanup = callback()
      if (typeof cleanup === 'function') returned.push(cleanup)
    },
  }
  exports.apply(ctx)
  assert.deepEqual(labels, ['turn-changes: dictionaries', 'turn-changes: settings card'])
  assert.equal(returned.length, 2)
  for (const cleanup of returned) cleanup()
  assert.deepEqual(called, ['locale', 'slot'])
})

test('every category switch the server declares has a place on the card', () => {
  const { exports } = loadClient()
  const declared = Object.keys(Config({}))
  const switches = declared.filter(key => key.startsWith('show')).sort()
  const sizes = declared
    .filter(key => !key.startsWith('show') && key !== 'shellTools' && key !== 'excludeDirs')
    .filter(key => key !== 'excludePaths' && key !== 'includePaths')
    .sort()
  const lists = declared.filter(key => key === 'excludePaths' || key === 'includePaths').sort()
  assert.deepEqual([...exports.SWITCH_KEYS].sort(), switches)
  assert.deepEqual([...exports.SIZE_KEYS].sort(), sizes)
  assert.deepEqual([...exports.LIST_KEYS].sort(), lists)
})

test('an unanswered snapshot shows every category and no invented numbers', () => {
  const { exports } = loadClient()
  const pending = { status: 'loading', value: undefined, base: undefined, user: undefined, revision: undefined, writable: false }
  assert.deepEqual(exports.switchesOf(pending).map(field => field.on), [true, true, true, true, true, true])
  assert.deepEqual(exports.sizesOf(pending).map(field => field.value), [undefined, undefined, undefined])
})

test('a hidden category and a user override both show in the model', () => {
  const { exports } = loadClient()
  const snapshot = snapshotOf({ value: { ...Config({}), showDeleted: false }, user: { showDeleted: false } })
  const fields = exports.switchesOf(snapshot)
  assert.equal(fields.find(field => field.key === 'showDeleted').on, false)
  assert.equal(fields.find(field => field.key === 'showDeleted').overridden, true)
  assert.equal(fields.find(field => field.key === 'showAdded').overridden, false)
})

test('byte limits are edited in MiB and written back in bytes', () => {
  const { exports } = loadClient()
  const sizes = exports.sizesOf(snapshotOf())
  const file = sizes.find(field => field.key === 'maxFileBytes')
  const budget = sizes.find(field => field.key === 'budgetBytes')
  assert.equal(file.value, Config({}).maxFileBytes / 1024 / 1024)
  assert.equal(file.unit, 'mib')
  assert.equal(budget.value, Config({}).budgetBytes / 1024 / 1024)
  assert.equal(sizes.find(field => field.key === 'maxFiles').unit, 'files')
  assert.equal(exports.unitToValue('maxFileBytes', '4'), 4 * 1024 * 1024)
  assert.equal(exports.unitToValue('maxFileBytes', String(file.value)), Config({}).maxFileBytes)
  assert.notEqual(Config({}).maxFileBytes, file.value, 'the edited unit and stored bytes differ')
  assert.equal(exports.unitToValue('maxFiles', '12'), 12)
  assert.equal(exports.unitToValue('maxFiles', ''), undefined)
  assert.equal(exports.unitToValue('maxFiles', 'zero'), undefined)
  assert.equal(exports.unitToValue('maxFiles', '0'), undefined)
})

test('an edit becomes one path-addressed settings write', () => {
  const { exports } = loadClient()
  assert.deepEqual(exports.switchOp('showBinary', false), { op: 'set', path: ['showBinary'], value: false })
  assert.deepEqual(exports.sizeOp('maxFiles', 20), { op: 'set', path: ['maxFiles'], value: 20 })
  assert.deepEqual(exports.resetOp('showOutside'), { op: 'unset', path: ['showOutside'] })
})

test('the path lists edit as lines and clear by unsetting', () => {
  const { exports } = loadClient()
  const snapshot = snapshotOf({
    value: { ...Config({}), excludePaths: ['public/big.json', '**/*.snap'] },
    user: { excludePaths: ['public/big.json', '**/*.snap'] },
  })
  const lists = exports.listsOf(snapshot)
  assert.deepEqual(lists.map(field => field.key), ['excludePaths', 'includePaths'])
  assert.equal(lists[0].lines, 'public/big.json\n**/*.snap')
  assert.equal(lists[0].overridden, true)
  assert.equal(lists[1].lines, '')
  assert.equal(lists[1].overridden, false)
  assert.deepEqual(exports.linesToValue('  src\n\n src/gen \r\ndocs '), ['src', 'src/gen', 'docs'])
  assert.deepEqual(exports.listOp('excludePaths', 'a\n b '), { op: 'set', path: ['excludePaths'], value: ['a', 'b'] })
  // An emptied list is unset, not `[]`: unsetting re-inherits the schema default.
  assert.deepEqual(exports.listOp('includePaths', '   \n'), { op: 'unset', path: ['includePaths'] })
})

test('unusable size and list values stay empty and numeric edits round', () => {
  const { exports } = loadClient()
  const pending = { status: 'loading', value: undefined, base: undefined, user: undefined, revision: undefined, writable: false }
  assert.deepEqual(exports.listsOf(pending).map(field => field.lines), ['', ''])
  assert.deepEqual(exports.listsOf(pending).map(field => field.overridden), [false, false])

  const odd = snapshotOf({
    value: { ...Config({}), excludePaths: ['a', 7, null, 'b'], includePaths: 'src', maxFiles: '12', maxFileBytes: NaN, budgetBytes: -Infinity },
  })
  const lists = exports.listsOf(odd)
  assert.equal(lists[0].lines, 'a\nb')
  assert.equal(lists[1].lines, '')
  assert.deepEqual(exports.sizesOf(odd).map(field => field.value), [undefined, undefined, undefined])

  assert.equal(exports.unitToValue('maxFileBytes', ' 4 '), 4 * 1024 * 1024)
  assert.equal(exports.unitToValue('maxFileBytes', '0.5'), 512 * 1024)
  assert.equal(exports.unitToValue('maxFileBytes', '-1'), undefined)
  assert.equal(exports.unitToValue('maxFileBytes', 'Infinity'), undefined)
  assert.equal(exports.unitToValue('maxFiles', '12.6'), 13)
  assert.equal(exports.unitToValue('maxFiles', '0.4'), undefined)
  assert.equal(exports.unitToValue('maxFileBytes', '1e308'), undefined)
  assert.equal(exports.unitToValue('maxFileBytes', 'nope'), undefined)
})

test('every card label and fixed copy key resolves in both dictionaries', () => {
  const { exports } = loadClient()
  const { ctx, calls } = fakeContext(snapshotOf())
  exports.apply(ctx)
  const { dictionaries } = calls.locale[0]
  const keys = new Set([
    'card.label', 'card.intro', 'card.group.show', 'card.group.budget', 'card.group.paths',
    'card.pathsHint', 'card.pathsPlaceholder', 'card.reset', 'card.overridden', 'card.loading',
    'card.unavailable', 'card.readOnly', 'card.saveFailed', 'card.saveConflict', 'card.saving',
  ])
  const snapshot = snapshotOf()
  for (const field of exports.switchesOf(snapshot)) keys.add(field.labelKey)
  for (const field of exports.sizesOf(snapshot)) {
    keys.add(field.labelKey)
    keys.add(`card.unit.${field.unit}`)
  }
  for (const field of exports.listsOf(snapshot)) keys.add(field.labelKey)
  for (const dictionary of [dictionaries.zh, dictionaries.en]) {
    for (const key of keys) {
      assert.equal(typeof dictionary[key], 'string', `missing translation: ${key}`)
      assert.ok(dictionary[key].trim() !== '', `empty translation: ${key}`)
    }
    for (const value of Object.values(dictionary)) {
      assert.equal(typeof value, 'string')
      assert.ok(value.trim() !== '')
    }
  }
})

test('null configuration layers project as defaults with no overrides', () => {
  const { exports } = loadClient()
  const snapshot = { status: 'ready', value: null, base: null, user: null, revision: 1, writable: true }
  const switches = exports.switchesOf(snapshot)
  assert.deepEqual(switches.map(field => field.on), [true, true, true, true, true, true])
  assert.deepEqual(switches.map(field => field.overridden), [false, false, false, false, false, false])
  assert.deepEqual(exports.sizesOf(snapshot).map(field => field.value), [undefined, undefined, undefined])
  assert.deepEqual(exports.listsOf(snapshot).map(field => field.lines), ['', ''])
  const textUser = { status: 'ready', value: {}, base: null, user: 'outer', revision: 1, writable: true }
  assert.equal(exports.switchesOf(textUser).every(field => field.overridden === false), true)

  assert.deepEqual([...exports.SWITCH_KEYS], ['showAdded', 'showModified', 'showDeleted', 'showOutside', 'showBinary', 'showOversized'])
  assert.deepEqual([...exports.SIZE_KEYS], ['maxFiles', 'maxFileBytes', 'budgetBytes'])
  assert.deepEqual([...exports.LIST_KEYS], ['excludePaths', 'includePaths'])
  assert.equal(exports.NAMESPACE, 'turn-changes')
  assert.equal(exports.BUNDLE, 'dsh-turn-changes')
  assert.equal(exports.SEAT, 'plugins.bundle.config')
})

test('manifest entry fields, locale files, patch row, and type declarations match the shipped surface', () => {
  const root = new URL('../../', import.meta.url)
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
  assert.equal(pkg.main, './lib/index.js')
  assert.equal(pkg.types, './lib/types/index.d.ts')
  assert.deepEqual(pkg.exports['.'], { types: './lib/types/index.d.ts', default: './lib/index.js' })
  assert.equal(pkg.exports['./package.json'], './package.json')
  assert.equal(pkg.exports['./locale/*'], './locale/*')
  assert.equal(pkg.files.includes('cordis.patch.yml'), true)
  assert.equal(pkg.files.includes('locale'), true)

  const patch = readFileSync(new URL('cordis.patch.yml', root), 'utf8')
  assert.match(patch, /^\s*-\s*id:\s*turn-changes\s*$/m)
  assert.match(patch, /^\s*name:\s*dsh-turn-changes\s*$/m)

  for (const [file, title] of [['locale/en.json', 'Turn changes'], ['locale/zh-CN.json', '本轮改动']]) {
    const parsed = JSON.parse(readFileSync(new URL(file, root), 'utf8'))
    assert.equal(parsed.meta.title, title)
    assert.equal(typeof parsed.meta.description, 'string')
    assert.ok(parsed.meta.description.trim() !== '')
  }

  const types = readFileSync(new URL('lib/types/index.d.ts', root), 'utf8')
  for (const name of ['name', 'inject', 'Config', 'WRITE_HINT', 'hasWriter', 'apply']) {
    assert.match(types, new RegExp(`export (?:declare )?(?:const|function|interface|type) ${name}\\b`), `missing type export: ${name}`)
  }
  for (const name of ['Session', 'SessionEvent', 'ToolExecution', 'HostContext']) {
    assert.match(types, new RegExp(`interface ${name}\\b`), `missing interface: ${name}`)
  }
})

test('a summary view renders nothing while the page view renders all three groups', () => {
  const summary = renderCard({ view: 'summary' })
  assert.equal(summary.tree, null)

  const page = renderCard()
  const nodes = nodesOf(page.tree)
  const text = textOf(page.tree)
  for (const key of [
    'card.intro', 'card.group.show', 'card.group.budget', 'card.group.paths', 'card.pathsHint',
    'card.showAdded', 'card.showModified', 'card.showDeleted', 'card.showOutside', 'card.showBinary', 'card.showOversized',
    'card.maxFiles', 'card.maxFileBytes', 'card.budgetBytes', 'card.excludePaths', 'card.includePaths',
    'card.unit.files', 'card.unit.mib',
  ]) {
    assert.ok(text.includes(key), `missing card copy: ${key}`)
  }
  assert.equal(page.calls.boundId, 'turn-changes')
  assert.equal(page.calls.bindNamespace, 'turn-changes')
  assert.equal(nodes.filter(node => node.tag === 'input' && node.props.type === 'checkbox').length, 6)
  assert.equal(nodes.filter(node => node.tag === 'input' && node.props.type === 'number').length, 3)
  assert.equal(nodes.filter(node => node.tag === 'textarea').length, 2)
  assert.equal(nodes.filter(node => node.tag === 'button').length, 0, 'no override means no restore button')

  const input = id => nodes.find(node => node.tag === 'input' && node.props.id === `turn-changes-${id}`)
  assert.equal(input('maxFiles').props.value, '500')
  assert.equal(input('maxFileBytes').props.value, '2')
  assert.equal(input('budgetBytes').props.value, '64')
  assert.equal(input('maxFiles').props.disabled, false)
  const area = id => nodes.find(node => node.tag === 'textarea' && node.props.id === `turn-changes-${id}`)
  assert.equal(area('excludePaths').props.value, '')
  assert.equal(area('includePaths').props.value, '')
  assert.equal(area('includePaths').props.placeholder, 'card.pathsPlaceholder')
})

test('loading, read-only, and unavailable snapshots explain themselves and disable every control', () => {
  const loading = renderCard({
    snapshot: { status: 'loading', value: undefined, base: undefined, user: undefined, revision: undefined, writable: false },
  })
  let text = textOf(loading.tree)
  assert.ok(text.includes('card.loading'))
  assert.equal(text.includes('card.readOnly'), false)
  assert.equal(nodesOf(loading.tree).filter(node => node.tag === 'input' && node.props.type === 'number').every(node => node.props.value === ''), true)
  assert.ok(nodesOf(loading.tree).filter(node => node.tag === 'input' || node.tag === 'textarea').every(node => node.props.disabled === true))
  assert.equal(nodesOf(loading.tree).filter(node => node.tag === 'input' && node.props.type === 'number').every(node => node.props.placeholder === 'card.loading'), true)

  const readOnly = renderCard({ snapshot: snapshotOf({ writable: false }) })
  text = textOf(readOnly.tree)
  assert.ok(text.includes('card.readOnly'))
  assert.equal(text.includes('card.loading'), false)
  assert.ok(nodesOf(readOnly.tree).filter(node => node.tag === 'input' || node.tag === 'textarea').every(node => node.props.disabled === true))

  const unavailable = renderCard({ unavailable: true })
  text = textOf(unavailable.tree)
  assert.ok(text.includes('card.unavailable'))
  assert.ok(nodesOf(unavailable.tree).filter(node => node.tag === 'input' || node.tag === 'textarea').every(node => node.props.disabled === true))
})

test('a subscribed snapshot update re-renders the card and unmounting unsubscribes', () => {
  const page = renderCard()
  assert.equal(page.calls.subscribes, 1)
  assert.equal(page.calls.unsubscribes, 0)
  const checkbox = index => nodesOf(page.tree).filter(node => node.tag === 'input' && node.props.type === 'checkbox')[index]
  assert.equal(checkbox(2).props.checked, true)
  assert.equal(textOf(page.tree).includes('card.overridden'), false)

  page.setSnapshot(snapshotOf({
    value: { ...Config({}), showDeleted: false },
    user: { showDeleted: false },
  }))
  assert.equal(checkbox(2).props.checked, false)
  assert.ok(textOf(page.tree).includes('card.overridden'))
  const resets = nodesOf(page.tree).filter(node => node.tag === 'button')
  assert.equal(resets.length, 1)
  assert.equal(textOf(page.tree).includes('card.reset'), true)

  page.runtime.unmount()
  assert.equal(page.calls.unsubscribes, 1)
})

test('a switch edit writes one path-addressed mutation with the snapshot revision and reports busy', async () => {
  let resolve
  const page = renderCard({
    mutate: () => new Promise(done => { resolve = done }),
  })
  const checkbox = nodesOf(page.tree).find(node => node.tag === 'input' && node.props.type === 'checkbox')
  checkbox.props.onChange({ target: { checked: false } })
  assert.deepEqual(page.calls.mutate, [{
    ops: [{ op: 'set', path: ['showAdded'], value: false }],
    revision: 1,
  }])
  assert.ok(textOf(page.tree).includes('card.saving'))
  assert.equal(nodesOf(page.tree).filter(node => node.tag === 'input' && node.props.type === 'checkbox').every(node => node.props.disabled === true), true)
  resolve(true)
  await new Promise(done => setTimeout(done, 0))
  assert.equal(textOf(page.tree).includes('card.saving'), false)
  assert.equal(nodesOf(page.tree).some(node => node.props.role === 'alert'), false)
  assert.equal(nodesOf(page.tree).filter(node => node.tag === 'input' && node.props.type === 'checkbox').every(node => node.props.disabled === false), true)
})

test('a rejected or refused mutation shows the save-failed alert and clears busy', async () => {
  for (const mutate of [async () => false, async () => { throw new Error('host refused') }]) {
    const page = renderCard({ mutate })
    const checkbox = nodesOf(page.tree).find(node => node.tag === 'input' && node.props.type === 'checkbox')
    checkbox.props.onChange({ target: { checked: false } })
    await new Promise(done => setTimeout(done, 0))
    const alert = nodesOf(page.tree).find(node => node.props.role === 'alert')
    assert.ok(alert, 'the alert node exists')
    assert.ok(textOf(page.tree).includes('card.saveFailed'))
    assert.equal(textOf(page.tree).includes('card.saving'), false)
  }
})

test('size rows commit on blur or Enter, skip invalid and unchanged drafts, and reset overrides', () => {
  const page = renderCard()
  const input = () => nodesOf(page.tree).find(node => node.tag === 'input' && node.props.id === 'turn-changes-maxFiles')
  input().props.onBlur()
  assert.equal(page.calls.mutate.length, 0, 'a blur with no draft writes nothing')
  input().props.onChange({ target: { value: '12' } })
  assert.equal(input().props.value, '12', 'the draft is shown while typing')
  assert.equal(page.calls.mutate.length, 0, 'typing alone never writes')
  input().props.onBlur()
  assert.deepEqual(page.calls.mutate[0], { ops: [{ op: 'set', path: ['maxFiles'], value: 12 }], revision: 1 })
  assert.equal(input().props.value, '500', 'the draft clears back to the accepted value')

  input().props.onChange({ target: { value: '500' } })
  input().props.onBlur()
  input().props.onChange({ target: { value: '0' } })
  input().props.onBlur()
  assert.equal(page.calls.mutate.length, 1, 'unchanged and invalid drafts write nothing')

  input().props.onChange({ target: { value: '20' } })
  input().props.onKeyDown({ key: 'Escape' })
  assert.equal(page.calls.mutate.length, 1, 'a non-Enter key does not commit')
  input().props.onKeyDown({ key: 'Enter' })
  assert.deepEqual(page.calls.mutate[1], { ops: [{ op: 'set', path: ['maxFiles'], value: 20 }], revision: 1 })

  const bytes = () => nodesOf(page.tree).find(node => node.tag === 'input' && node.props.id === 'turn-changes-maxFileBytes')
  bytes().props.onChange({ target: { value: '4.5' } })
  bytes().props.onBlur()
  assert.deepEqual(page.calls.mutate[2], { ops: [{ op: 'set', path: ['maxFileBytes'], value: 4.5 * 1024 * 1024 }], revision: 1 })

  const overridden = renderCard({
    snapshot: snapshotOf({
      value: { ...Config({}), maxFiles: 12 },
      user: { maxFiles: 12 },
    }),
  })
  const overriddenInput = () => nodesOf(overridden.tree).find(node => node.tag === 'input' && node.props.id === 'turn-changes-maxFiles')
  assert.equal(overriddenInput().props.value, '12')
  assert.ok(textOf(overridden.tree).includes('card.overridden'))
  const reset = nodesOf(overridden.tree).find(node => node.tag === 'button')
  reset.props.onClick()
  assert.deepEqual(overridden.calls.mutate[0], { ops: [{ op: 'unset', path: ['maxFiles'] }], revision: 1 })
})

test('switch rows reset overrides through the same write path', () => {
  const page = renderCard({
    snapshot: snapshotOf({
      value: { ...Config({}), showDeleted: false },
      user: { showDeleted: false },
    }),
  })
  const checkboxes = nodesOf(page.tree).filter(node => node.tag === 'input' && node.props.type === 'checkbox')
  assert.equal(checkboxes[2].props.checked, false)
  assert.ok(textOf(page.tree).includes('card.overridden'))
  const reset = nodesOf(page.tree).find(node => node.tag === 'button')
  reset.props.onClick()
  assert.deepEqual(page.calls.mutate[0], { ops: [{ op: 'unset', path: ['showDeleted'] }], revision: 1 })
})

test('list rows commit on blur only, clear by unsetting, and restore overrides', () => {
  const page = renderCard()
  const area = () => nodesOf(page.tree).find(node => node.tag === 'textarea' && node.props.id === 'turn-changes-excludePaths')
  area().props.onChange({ target: { value: 'a\n b ' } })
  assert.equal(page.calls.mutate.length, 0, 'typing alone never writes')
  area().props.onBlur()
  assert.deepEqual(page.calls.mutate[0], {
    ops: [{ op: 'set', path: ['excludePaths'], value: ['a', 'b'] }],
    revision: 1,
  })

  area().props.onChange({ target: { value: '  \n' } })
  area().props.onBlur()
  assert.deepEqual(page.calls.mutate[1], { ops: [{ op: 'unset', path: ['excludePaths'] }], revision: 1 })

  const unchanged = renderCard()
  const bare = nodesOf(unchanged.tree).find(node => node.tag === 'textarea' && node.props.id === 'turn-changes-includePaths')
  bare.props.onBlur()
  bare.props.onChange({ target: { value: '' } })
  bare.props.onBlur()
  assert.equal(unchanged.calls.mutate.length, 0)

  const overridden = renderCard({
    snapshot: snapshotOf({
      value: { ...Config({}), excludePaths: ['src'] },
      user: { excludePaths: ['src'] },
    }),
  })
  const overriddenArea = nodesOf(overridden.tree).find(node => node.tag === 'textarea' && node.props.id === 'turn-changes-excludePaths')
  assert.equal(overriddenArea.props.value, 'src')
  assert.ok(textOf(overridden.tree).includes('card.overridden'))
  const reset = nodesOf(overridden.tree).find(node => node.tag === 'button')
  reset.props.onClick()
  assert.deepEqual(overridden.calls.mutate[0], { ops: [{ op: 'unset', path: ['excludePaths'] }], revision: 1 })
})
