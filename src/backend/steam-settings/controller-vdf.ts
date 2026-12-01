interface VdfObject {
  fields: Map<string, string[]>
  blocks: Map<string, VdfObject[]>
}

function node(): VdfObject {
  return { fields: new Map(), blocks: new Map() }
}

function append<T>(entries: Map<string, T[]>, key: string, value: T): void {
  const list = entries.get(key)
  if (list) list.push(value)
  else entries.set(key, [value])
}

function* tokenize(source: string): Generator<string, void> {
  const tokens = /\s+|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|[{}]|[^\s{}"]+|"/gu
  for (const [token] of source.matchAll(tokens)) {
    if (token === '"') throw new Error('Unterminated controller VDF string')
    if (token.trim() && !token.startsWith('//')) yield token
  }
}

function unquote(token: string): string {
  return token.startsWith('"')
    ? token.slice(1, -1).replace(/\\(["\\])/gu, '$1')
    : token
}

// Steam Input KeyValues has repeated group, preset and binding keys. The
// parser steam-user uses for app info overwrites repeated keys.
function parseVdf(source: string): VdfObject {
  const root = node()
  const stack = [root]
  const tokens = tokenize(source)
  for (const token of tokens) {
    if (token === '}') {
      if (stack.length === 1)
        throw new Error('Unexpected controller VDF closing brace')
      stack.pop()
      continue
    }

    const value = tokens.next().value
    if (token === '{' || value === '}' || value === undefined)
      throw new Error('Invalid controller VDF key or value')
    const key = unquote(token).toLowerCase()
    const current = stack.at(-1)!
    if (value === '{') {
      const child = node()
      append(current.blocks, key, child)
      stack.push(child)
    } else {
      append(current.fields, key, unquote(value))
    }
  }
  if (stack.length !== 1) throw new Error('Incomplete controller VDF')
  return root
}

function field(node: VdfObject | undefined, key: string): string {
  return node?.fields.get(key)?.[0] ?? ''
}

function child(node: VdfObject | undefined, key: string) {
  return node?.blocks.get(key)?.[0]
}

const faceButtons = {
  button_a: 'A',
  button_b: 'B',
  button_x: 'X',
  button_y: 'Y',
}
const switchButtons = {
  button_escape: 'START',
  button_menu: 'BACK',
  left_bumper: 'LBUMPER',
  right_bumper: 'RBUMPER',
}
const dpadButtons = {
  dpad_north: 'DUP',
  dpad_south: 'DDOWN',
  dpad_west: 'DLEFT',
  dpad_east: 'DRIGHT',
}
const leftStickButtons = {
  dpad_north: 'DLJOYUP',
  dpad_south: 'DLJOYDOWN',
  dpad_west: 'DLJOYLEFT',
  dpad_east: 'DLJOYRIGHT',
  click: 'LSTICK',
}
const rightStickButtons = {
  dpad_north: 'DRJOYUP',
  dpad_south: 'DRJOYDOWN',
  dpad_west: 'DRJOYLEFT',
  dpad_east: 'DRJOYRIGHT',
  click: 'RSTICK',
}

interface Source {
  digital: ReadonlyMap<string, string>
  analog?: string
}

function source(digital: Record<string, string>, analog?: string): Source {
  return { digital: new Map(Object.entries(digital)), analog }
}

// Key a source by both the physical control and its active Steam Input mode.
// In dpad mode a stick generates directions; in joystick mode only its click is digital.
const inputSources = new Map([
  ['switch/switches', source(switchButtons)],
  ['button_diamond/four_buttons', source(faceButtons)],
  ['dpad/dpad', source(dpadButtons)],
  ['dpad/joystick_move', source({}, 'DPAD')],
  ['left_trigger/trigger', source({ click: 'DLTRIGGER' }, 'LTRIGGER')],
  ['right_trigger/trigger', source({ click: 'DRTRIGGER' }, 'RTRIGGER')],
  ['joystick/dpad', source(leftStickButtons)],
  ['right_joystick/dpad', source(rightStickButtons)],
  ['joystick/joystick_move', source({ click: 'LSTICK' }, 'LJOY')],
  ['right_joystick/joystick_move', source({ click: 'RSTICK' }, 'RJOY')],
  ['joystick/joystick_camera', source({ click: 'LSTICK' }, 'LJOY')],
  ['right_joystick/joystick_camera', source({ click: 'RSTICK' }, 'RJOY')],
])

interface ActionBinding {
  action: string
  control: string
  mode?: string
}

function digitalAction(command: string, setName: string) {
  const [, targetSet, action] =
    /^game_action\s+([^\s,]+)\s+([^\s,]+)/iu.exec(command.trim()) ?? []
  return targetSet?.toLowerCase() === setName ? action : undefined
}

function buttonCommands(input: VdfObject) {
  const presses = child(input, 'activators')?.blocks ?? []
  return [...presses].flatMap(([press, activators]) =>
    activators.flatMap((activator) => {
      const bindings = child(activator, 'bindings')?.fields.get('binding') ?? []
      return bindings.map((command) => ({ press, command }))
    }),
  )
}

function* digitalBindings(group: VdfObject, source: Source, setName: string) {
  for (const [input, nodes] of child(group, 'inputs')?.blocks ?? []) {
    const control = source.digital.get(input)
    for (const { press, command } of nodes.flatMap(buttonCommands)) {
      const action =
        press === 'full_press' ? digitalAction(command, setName) : undefined
      yield control && action ? { action, control } : null
    }
  }
}

function safeActionSetName(name: string) {
  // The filename must fit on macOS and avoid Windows device names.
  return (
    name &&
    Buffer.byteLength(`${name}.txt`) <= 255 &&
    !/[<>:"/\\|?*\p{Cc}]|[. ]$/u.test(name) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(
      name,
    )
  )
}

function* activeSources(preset: VdfObject) {
  const bindings = child(preset, 'group_source_bindings')?.fields ?? []
  for (const [id, links] of bindings) {
    for (const link of links) {
      const [input, state] = link.trim().toLowerCase().split(/\s+/u)
      if (input && state === 'active') yield { id, input }
    }
  }
}

function* presetBindings(
  preset: VdfObject,
  groups: Map<string, VdfObject>,
  setName: string,
  skipped: Set<string>,
): Generator<ActionBinding | null> {
  for (const { id, input } of activeSources(preset)) {
    const group = groups.get(id)
    const mode = field(group, 'mode').toLowerCase()
    const source = inputSources.get(`${input}/${mode}`)
    if (!group || !source) {
      skipped.add(`unsupported input source ${input}/${mode || 'unknown'}`)
      continue
    }

    const analogAction = field(child(group, 'gameactions'), setName)
    if (analogAction)
      yield source.analog
        ? { action: analogAction, control: source.analog, mode }
        : null
    yield* digitalBindings(group, source, setName)
  }
}

function formatBindings(
  bindings: Iterable<ActionBinding | null>,
  skipped: Set<string>,
) {
  const result = new Map<string, ActionBinding & { controls: Set<string> }>()
  for (const binding of bindings) {
    if (!binding || !/^[^\s=,\p{Cc}]+$/u.test(binding.action)) {
      skipped.add('unsupported action bindings')
      continue
    }
    const key = binding.action.toLowerCase()
    const previous = result.get(key)
    if (previous && previous.mode !== binding.mode) {
      // GBE allows several controls for one action but only one analog mode.
      skipped.add(`conflicting modes for ${binding.action}`)
      continue
    }
    if (previous) previous.controls.add(binding.control)
    else result.set(key, { ...binding, controls: new Set([binding.control]) })
  }
  return [...result.values()].map(
    ({ action, controls, mode }) =>
      `${action}=${[...controls].join(',')}${mode ? `=${mode}` : ''}`,
  )
}

export function parseControllerVdf(vdf: string, advertisedType = '') {
  const mapping = child(parseVdf(vdf), 'controller_mappings')
  const type = field(mapping, 'controller_type').toLowerCase() || advertisedType
  const skipped = new Set<string>()
  const groups = new Map<string, VdfObject>()
  for (const group of mapping?.blocks.get('group') ?? []) {
    const id = field(group, 'id')
    if (id) groups.set(id, group)
  }
  const actionSets = collectActionSets(mapping, groups, skipped)
  return { type, actionSets, skipped }
}

function collectActionSets(
  mapping: VdfObject | undefined,
  groups: Map<string, VdfObject>,
  skipped: Set<string>,
) {
  const actionSets = new Map<string, string>()
  const seen = new Set<string>()
  const layers = child(mapping, 'action_layers')?.blocks
  for (const preset of mapping?.blocks.get('preset') ?? []) {
    const name = field(preset, 'name')
    const key = name.toLowerCase()
    const fileKey = key.normalize('NFC')
    if (!safeActionSetName(name) || seen.has(fileKey) || layers?.has(key)) {
      skipped.add('unsupported action set or layer')
      continue
    }
    seen.add(fileKey)
    const lines = formatBindings(
      presetBindings(preset, groups, key, skipped),
      skipped,
    )
    if (lines.length) actionSets.set(`${name}.txt`, `${lines.join('\n')}\n`)
    else skipped.add(`no supported bindings in ${name}`)
  }
  return actionSets
}
