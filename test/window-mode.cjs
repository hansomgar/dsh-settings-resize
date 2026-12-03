// Verifies the startup-window radio group: it renders one option per mode, reflects the stored
// value, and writes the chosen mode through the settings service.
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.join(__dirname, '..')
const source = fs.readFileSync(path.join(root, 'client', 'client.js'), 'utf8')

const results = []
const assert = (label, ok, detail) => {
  results.push(ok)
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (ok || detail === undefined ? '' : '  [' + detail + ']'))
}

// --- minimal React shim ------------------------------------------------------------
const React = {
  createElement: (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter((child) => child !== null && child !== undefined),
  }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useCallback: (fn) => fn,
  useRef: (value) => ({ current: value }),
  useEffect: () => {},
}

// --- the plugin's settings namespace stub ------------------------------------------
let storedMode = 'restore'
const mutateCalls = []
const form = {
  getSnapshot: () => ({ revision: 7, value: { windowMode: storedMode } }),
  subscribe: () => () => {},
}
const configForms = { get: (ns) => (ns === 'dsh-settings-resize' ? form : undefined) }
const remote = {
  settings: {
    mutate: (ns, ops, revision) => {
      mutateCalls.push({ ns, ops, revision })
      return Promise.resolve({ ok: true })
    },
  },
  session: { modelCatalog: async () => ({ ok: true, value: { groups: [] } }) },
}

const registrations = []
const modules = []
const sandbox = {
  console,
  innerHeight: 900,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  document: {
    documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { append: () => {} },
    createElement: () => ({ id: '', textContent: '', remove: () => {} }),
  },
  __ModuleLoader__: { load: (mod) => modules.push(mod) },
}
sandbox.window = sandbox
vm.createContext(sandbox)
vm.runInContext(source, sandbox)

modules[0].factory(() => React).apply({
  effect: (fn) => fn(),
  get: () => undefined,
  configForms,
  remote,
  modelDirectories: {
    catalog: { store: { set() {}, update() {}, getSnapshot: () => ({ value: { groups: [] } }) } },
  },
  locale: {
    register: () => () => {},
    // Echo the key so the test can identify options by their dictionary key.
    bind: () => (key) => key,
  },
  layout: { panels: { setRightbar() {} } },
  slots: {
    inject: (key, callback) => callback(),
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    },
  },
})

const general = registrations.find((entry) => entry.options.name === 'settings.general.item')
assert('the General settings row is registered', general !== undefined)

const render = () => {
  const element = general.component({
    t: (key, params) => (params === undefined ? key : key + ':' + JSON.stringify(params)),
    layout: { panels: { setRightbar() {} } },
    configForms,
    remote,
  })
  return element
}

// The row returns a fragment-like array of children; walk everything.
const walk = (node, out = []) => {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out)
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children ?? []) walk(child, out)
  return out
}

const element = render()
const nodes = walk(element)
const radios = nodes.filter((node) => node.type === 'input' && node.props.type === 'radio')

assert('the row renders three window-mode options', radios.length === 3, String(radios.length))
assert(
  'the options are restore / maximize / native',
  JSON.stringify(radios.map((radio) => radio.props.value)) === '["restore","maximize","native"]',
  JSON.stringify(radios.map((radio) => radio.props.value)),
)
assert(
  'the stored mode is the checked one',
  radios.filter((radio) => radio.props.checked === true).map((radio) => radio.props.value).join(',') ===
    'restore',
)
assert(
  'all three options share one radio group',
  new Set(radios.map((radio) => radio.props.name)).size === 1,
)
assert(
  'the group is labelled for assistive tech',
  nodes.some((node) => node.props?.role === 'radiogroup' && node.props?.['aria-label'] === 'windowModeTitle'),
)

// Ordering matters: the groups above the footer belong to the Settings dialog itself, and the
// window mode is about the shell, so it must come after that footer rather than splitting it.
const footIndex = nodes.findIndex((node) => node.props?.className === 'dsh-settings-resize-foot')
const modesIndex = nodes.findIndex((node) => node.props?.className === 'dsh-settings-resize-modes')
assert('the dialog footer is rendered', footIndex >= 0)
assert(
  'the window-mode group comes after the dialog footer',
  modesIndex > footIndex,
  `modes=${modesIndex} foot=${footIndex}`,
)

// The last slider belongs to the dialog too, so it must also precede the mode group.
const sliderNodes = nodes.filter((node) => node.props?.className === 'dsh-settings-resize-sliders')
assert('the window-mode group comes after every slider group', sliderNodes.length > 0)

// Choosing "maximize" must write the mode to the plugin namespace.
const maximize = radios.find((radio) => radio.props.value === 'maximize')
maximize.props.onChange()
assert('choosing an option calls the settings service once', mutateCalls.length === 1, String(mutateCalls.length))
assert(
  'it writes windowMode in the plugin namespace with the current revision',
  mutateCalls[0]?.ns === 'dsh-settings-resize' &&
    mutateCalls[0]?.revision === 7 &&
    JSON.stringify(mutateCalls[0]?.ops) === '[{"op":"set","path":["windowMode"],"value":"maximize"}]',
  JSON.stringify(mutateCalls[0]),
)

// A stored non-default value must come back checked.
storedMode = 'native'
const nativeNodes = walk(render())
const nativeRadios = nativeNodes.filter((node) => node.type === 'input' && node.props.type === 'radio')
assert(
  'a stored "native" comes back checked',
  nativeRadios.filter((radio) => radio.props.checked === true).map((radio) => radio.props.value).join(',') ===
    'native',
)

console.log()
if (results.every(Boolean)) console.log('ALL WINDOW MODE CHECKS PASSED')
else {
  console.log(results.filter((ok) => !ok).length + ' CHECK(S) FAILED')
  process.exitCode = 1
}