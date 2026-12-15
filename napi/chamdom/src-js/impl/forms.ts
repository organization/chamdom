import { IFACE } from '../generated/ids.ts'
import { domException, typeError } from '../errors.ts'
import {
  CONNECTED,
  DOCUMENT_NODE,
  ELEMENT_NODE,
  KIND,
  NS_HTML,
  TEXT_NODE,
  binding,
  elementLocalName,
  namespaceOf,
  read,
} from '../native.ts'
import { NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, ownerDocumentOf, realmOfNode, tie, wrap } from '../wrap.ts'
import {
  HTMLCollection,
  HTMLCollectionImpl,
  collectionIds,
  collectionState,
  createCollection,
  liveNodeList,
  namedMatch,
  nodeListIds,
} from './collections.ts'
import { getAttributeValue, removeAttributeValue, setAttributeValue } from './element.ts'
import { createEvent, dispatch, eventState, fire } from './events.ts'
import { documentState, originOf, parseURL } from './document.ts'
import { fetchFollowingRedirects } from '../redirects.ts'
import { File as HostFile } from 'node:buffer'

import { createBlob, createFileList, hostBlobOf } from './file.ts'
import { enqueueFormReset, isCustomFormAssociated, isFormAssociatedCustomElement } from './custom-elements.ts'
import { closeDialog } from './dialog.ts'
import { firstSummary } from './html.ts'
import { opaqueRangeReplacement } from './opaque-range.ts'
import { multipart, outputEncoding, textPlain, urlencoded } from './form-encoding.ts'
import { type FormRequest, hooks } from './hooks.ts'
import { mutations } from './mutations.ts'
import { enableMutationLog } from './observers.ts'
import { asciiLowercase, idOfSelf } from './node.ts'
import { parseFloatingPoint, parseNonNegativeInteger, reflect } from './reflect.ts'
import {
  bumpAttributeVersion,
  childrenOf,
  currentAttributeVersion,
  firstChildOf,
  following,
  followingSkippingChildren,
  isInclusiveAncestor,
  kindOf,
  parentOf,
  rootOf,
  treeVersion,
} from './tree.ts'
import { resolveReferenceTarget, retarget, shadowHost } from './shadow.ts'
import { consumeUserActivation, hasTransientActivation, queueTask, sameOriginWithTop } from './window.ts'
import { showSelectPicker } from './picker.ts'
import { isBeingRendered, isEditingHost } from './html.ts'
import { imageDimension } from './image.ts'

const isHTML = (id: number, ...names: string[]): boolean =>
  kindOf(id) === ELEMENT_NODE && namespaceOf(id) === NS_HTML && names.includes(elementLocalName(id))

interface ControlState {
  value: string
  dirtyValue: boolean
  checked: boolean
  dirtyChecked: boolean
  indeterminate: boolean
  selectionStart: number
  selectionEnd: number
  selectionDirection: 'forward' | 'backward' | 'none'
  customValidity: string
  validityFlags: Validity | null
  selected: boolean
  selectedSet: boolean
  dirtySelected: boolean
  checkedSet: boolean
  selectionSet: boolean
  files: object | null
  userEdited: boolean
  userValidity: boolean
  userInput: boolean
  type: string
  settled: string
}

let statesVersion = 0

export const formStatesVersion = (): number => statesVersion

const countWrites: ProxyHandler<ControlState> = {
  set(target, key, value) {
    if (!Object.is(Reflect.get(target, key), value)) {
      statesVersion++
    }
    return Reflect.set(target, key, value)
  },
}

export function controlState(id: number): ControlState {
  const element = Platform.unwrap(wrap(id)!) as NodeImpl
  const extra = NodeImpl.extra(element)
  let state = extra.control as ControlState | undefined
  if (state !== undefined) {
    return state
  }
  state = {
    value: '',
    dirtyValue: false,
    checked: false,
    dirtyChecked: false,
    indeterminate: false,
    selectionStart: 0,
    selectionEnd: 0,
    selectionDirection: 'none',
    customValidity: '',
    validityFlags: null,
    selected: false,
    selectedSet: false,
    dirtySelected: false,
    checkedSet: false,
    selectionSet: false,
    files: null,
    userEdited: false,
    userValidity: false,
    userInput: false,
    type: isHTML(id, 'input') ? inputType(id) : '',
    settled: '',
  }
  if (isHTML(id, 'input', 'textarea')) {
    let value = ''
    Object.defineProperty(state, 'value', {
      enumerable: true,
      get: () => value,
      set(next: string) {
        value = next
        binding.setControlValue(id, next)
      },
    })
  }
  state = new Proxy(state, countWrites)
  extra.control = state
  return state
}

const peekState = (id: number): ControlState | undefined => {
  const object = wrapIfExists(id)
  return object === undefined
    ? undefined
    : (NodeImpl.extra(Platform.unwrap(object) as NodeImpl).control as ControlState | undefined)
}

let wrapIfExists: (id: number) => object | undefined = () => undefined

export const setWrapperLookup = (lookup: (id: number) => object | undefined): void => {
  wrapIfExists = lookup
}

const INPUT_TYPES = new Set([
  'hidden',
  'text',
  'search',
  'tel',
  'url',
  'email',
  'password',
  'date',
  'month',
  'week',
  'time',
  'datetime-local',
  'number',
  'range',
  'color',
  'checkbox',
  'radio',
  'file',
  'submit',
  'image',
  'reset',
  'button',
])

const typeState = (value: string | null): string => {
  const lowered = asciiLowercase(value ?? '')
  return INPUT_TYPES.has(lowered) ? lowered : 'text'
}

export const inputType = (id: number): string => typeState(getAttributeValue(id, 'type'))

type ValueMode = 'value' | 'default' | 'default/on' | 'filename'

const valueMode = (type: string): ValueMode => {
  switch (type) {
    case 'hidden':
    case 'submit':
    case 'image':
    case 'reset':
    case 'button':
      return 'default'
    case 'checkbox':
    case 'radio':
      return 'default/on'
    case 'file':
      return 'filename'
    default:
      return 'value'
  }
}

const SELECTION_TYPES = new Set(['text', 'search', 'url', 'tel', 'password'])

const stripNewlines = (value: string): string => value.replace(/[\r\n]/g, '')
const stripWhitespace = (value: string): string => value.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '')

const DAY = 86400000
const WEEK = 7 * DAY

function utcDate(year: number, month: number, day: number): number {
  const date = new Date(0)
  date.setUTCFullYear(year, month, day)
  return date.getTime()
}

const daysInMonth = (year: number, month: number): number =>
  month === 2
    ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
      ? 29
      : 28
    : [4, 6, 9, 11].includes(month)
      ? 30
      : 31

function firstWeek(year: number): number {
  const january4 = utcDate(year, 0, 4)
  return january4 - ((new Date(january4).getUTCDay() + 6) % 7) * DAY
}

const finite = (value: number): number | null => (Number.isFinite(value) ? value : null)

function parseDate(value: string): number | null {
  const match = /^(\d{4,})-(\d\d)-(\d\d)$/.exec(value)
  const [year, month, day] = match === null ? [0, 0, 0] : [Number(match[1]), Number(match[2]), Number(match[3])]
  return year > 0 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
    ? finite(utcDate(year, month - 1, day))
    : null
}

function parseMonth(value: string): number | null {
  const match = /^(\d{4,})-(\d\d)$/.exec(value)
  const [year, month] = match === null ? [0, 0] : [Number(match[1]), Number(match[2])]
  return year > 0 && month >= 1 && month <= 12 ? (year - 1970) * 12 + month - 1 : null
}

function parseWeek(value: string): number | null {
  const match = /^(\d{4,})-W(\d\d)$/.exec(value)
  const [year, week] = match === null ? [0, 0] : [Number(match[1]), Number(match[2])]
  return year > 0 && week >= 1 && week <= (firstWeek(year + 1) - firstWeek(year)) / WEEK
    ? finite(firstWeek(year) + (week - 1) * WEEK)
    : null
}

function parseTime(value: string): number | null {
  const match = /^(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?$/.exec(value)
  if (match === null) {
    return null
  }
  const [hours, minutes, seconds] = [Number(match[1]), Number(match[2]), Number(match[3] ?? '0')]
  return hours < 24 && minutes < 60 && seconds < 60
    ? ((hours * 60 + minutes) * 60 + seconds) * 1000 + Number((match[4] ?? '').padEnd(3, '0'))
    : null
}

function parseDateTime(value: string): number | null {
  const match = /^(\d{4,}-\d\d-\d\d)[T ](.*)$/.exec(value)
  const date = match === null ? null : parseDate(match[1])
  const time = match === null ? null : parseTime(match[2])
  return date === null || time === null ? null : date + time
}

const pad = (value: number, length = 2): string => `${value}`.padStart(length, '0')

function formatDate(value: number): string {
  const date = new Date(Math.floor(value))
  const year = date.getUTCFullYear()
  return year > 0 ? `${pad(year, 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` : ''
}

function formatMonth(value: number): string {
  const months = Math.floor(value)
  const year = Math.floor(months / 12) + 1970
  return year > 0 ? `${pad(year, 4)}-${pad(months - (year - 1970) * 12 + 1)}` : ''
}

function formatWeek(value: number): string {
  const day = Math.floor(value / DAY) * DAY
  const monday = day - ((new Date(day).getUTCDay() + 6) % 7) * DAY
  const year = new Date(monday + 3 * DAY).getUTCFullYear()
  return year > 0 ? `${pad(year, 4)}-W${pad((monday - firstWeek(year)) / WEEK + 1)}` : ''
}

function formatTime(value: number): string {
  const time = ((Math.floor(value) % DAY) + DAY) % DAY
  const clock = `${pad(Math.floor(time / 3600000))}:${pad(Math.floor(time / 60000) % 60)}`
  const seconds = Math.floor(time / 1000) % 60
  const millis = time % 1000
  if (seconds === 0 && millis === 0) {
    return clock
  }
  return `${clock}:${pad(seconds)}${millis === 0 ? '' : `.${pad(millis, 3).replace(/0+$/, '')}`}`
}

function formatDateTime(value: number): string {
  const date = formatDate(value)
  return date === '' ? '' : `${date}T${formatTime(value)}`
}

const formatNumber = (value: number): string => `${value}`

interface NumericInput {
  parse: (value: string) => number | null
  format: (value: number) => string
  step: number
  scale: number
  base: number
}

const NUMERIC_INPUTS: Record<string, NumericInput | undefined> = {
  date: { parse: parseDate, format: formatDate, step: 1, scale: DAY, base: 0 },
  month: { parse: parseMonth, format: formatMonth, step: 1, scale: 1, base: 0 },
  week: { parse: parseWeek, format: formatWeek, step: 1, scale: WEEK, base: -259200000 },
  time: { parse: parseTime, format: formatTime, step: 60, scale: 1000, base: 0 },
  'datetime-local': { parse: parseDateTime, format: formatDateTime, step: 60, scale: 1000, base: 0 },
  number: { parse: parseFloatingPoint, format: formatNumber, step: 1, scale: 1, base: 0 },
  range: { parse: parseFloatingPoint, format: formatNumber, step: 1, scale: 1, base: 0 },
}

const DATE_INPUTS = new Set(['date', 'month', 'week', 'time'])

function decimals(...values: number[]): [bigint[], number] {
  const parts = values.map((value) => {
    const [mantissa, exponent = '0'] = `${value}`.split('e')
    const [whole, fraction = ''] = mantissa.split('.')
    return [BigInt(whole + fraction), Number(exponent) - fraction.length] as const
  })
  const scale = Math.min(...parts.map(([, exponent]) => exponent))
  return [parts.map(([digits, exponent]) => digits * 10n ** BigInt(exponent - scale)), scale]
}

const fromDecimal = (digits: bigint, scale: number): number => Number(`${digits}e${scale}`)

function isStepAligned(value: number, base: number, step: number): boolean {
  const [[digits, baseDigits, stepDigits]] = decimals(value, base, step)
  return (digits - baseDigits) % stepDigits === 0n
}

function alignToStep(value: number, base: number, step: number, up: boolean): number {
  const [[digits, baseDigits, stepDigits], scale] = decimals(value, base, step)
  const offset = digits - baseDigits
  let steps = offset / stepDigits
  if (steps * stepDigits !== offset && offset > 0n === up) {
    steps += up ? 1n : -1n
  }
  return fromDecimal(steps * stepDigits + baseDigits, scale)
}

function addSteps(value: number, step: number, count: number): number {
  const [[digits, stepDigits], scale] = decimals(value, step)
  return fromDecimal(digits + stepDigits * BigInt(count), scale)
}

function numberAttributeOf(id: number, input: NumericInput, name: string): number | null {
  const value = getAttributeValue(id, name)
  return value === null ? null : input.parse(value)
}

function inputLimits(id: number, type: string, input: NumericInput): [number | null, number | null] {
  const min = numberAttributeOf(id, input, 'min')
  const max = numberAttributeOf(id, input, 'max')
  if (type === 'range') {
    return [min ?? 0, Math.max(max ?? 100, min ?? 0)]
  }
  return [min, max]
}

function allowedStep(id: number, input: NumericInput): number | null {
  const step = getAttributeValue(id, 'step')
  if (step !== null && asciiLowercase(step) === 'any') {
    return null
  }
  const parsed = step === null ? null : parseFloatingPoint(step)
  const [[digits], scale] = decimals(parsed !== null && parsed > 0 ? parsed : input.step)
  return fromDecimal(digits * BigInt(input.scale), scale)
}

const stepBase = (id: number, input: NumericInput): number =>
  numberAttributeOf(id, input, 'min') ?? numberAttributeOf(id, input, 'value') ?? input.base

const VALID_FLOAT = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/

function rangeValue(id: number, value: string): string {
  const input = NUMERIC_INPUTS.range!
  const [min, max] = inputLimits(id, 'range', input) as [number, number]
  const parsed = VALID_FLOAT.test(value) ? parseFloatingPoint(value) : null
  let number = Math.min(Math.max(parsed ?? min + (max - min) / 2, min), max)
  const step = allowedStep(id, input)
  const base = stepBase(id, input)
  if (step !== null && !isStepAligned(number, base, step)) {
    const target = number
    const candidates = [alignToStep(target, base, step, true), alignToStep(target, base, step, false)].filter(
      (candidate) => candidate >= min && candidate <= max,
    )
    candidates.sort((a, b) => Math.abs(a - target) - Math.abs(b - target))
    number = candidates[0] ?? number
  }
  return formatNumber(number)
}

function sanitize(type: string, value: string, id: number): string {
  switch (type) {
    case 'text':
    case 'search':
    case 'tel':
    case 'password':
      return stripNewlines(value)
    case 'url':
      return stripWhitespace(stripNewlines(value))
    case 'email':
      if (getAttributeValue(id, 'multiple') !== null) {
        return value
          .split(',')
          .map((part) => stripWhitespace(part))
          .join(',')
      }
      return stripWhitespace(stripNewlines(value))
    case 'number':
      return VALID_FLOAT.test(value) && Number.isFinite(Number(value)) ? value : ''
    case 'range':
      return rangeValue(id, value)
    case 'color':
      return binding.colorWellValue(
        value,
        getAttributeValue(id, 'alpha') !== null,
        asciiLowercase(getAttributeValue(id, 'colorspace') ?? '') === 'display-p3',
      )
    case 'date':
    case 'month':
    case 'week':
    case 'time':
      return NUMERIC_INPUTS[type]!.parse(value) === null ? '' : value
    case 'datetime-local': {
      const parsed = parseDateTime(value)
      return parsed === null ? '' : formatDateTime(parsed)
    }
    default:
      return value
  }
}

export function inputValue(id: number): string {
  const type = inputType(id)
  switch (valueMode(type)) {
    case 'default':
      return getAttributeValue(id, 'value') ?? ''
    case 'default/on':
      return getAttributeValue(id, 'value') ?? 'on'
    case 'filename': {
      const files = peekState(id)?.files as { length: number; 0?: { name: string } } | null | undefined
      return files !== null && files !== undefined && files.length > 0 ? `C:\\fakepath\\${files[0]!.name}` : ''
    }
    default: {
      const state = peekState(id)
      if (state !== undefined && state.dirtyValue) {
        return state.value
      }
      return sanitize(type, getAttributeValue(id, 'value') ?? '', id)
    }
  }
}

export function setInputValue(R: Realm, id: number, value: string): void {
  const type = inputType(id)
  switch (valueMode(type)) {
    case 'default':
    case 'default/on':
      setAttributeValue(R, id, 'value', value)
      return
    case 'filename':
      if (value !== '') {
        throw domException(R, 'InvalidStateError', 'The value of a file input can only be set to the empty string.')
      }
      controlState(id).files = null
      return
    default: {
      const state = controlState(id)
      const old = inputValue(id)
      state.value = sanitize(type, value, id)
      state.dirtyValue = true
      state.userEdited = false
      if (old !== state.value) {
        state.selectionStart = state.value.length
        state.selectionEnd = state.value.length
        state.selectionDirection = 'none'
        state.selectionSet = true
      }
    }
  }
}

export function isChecked(id: number): boolean {
  const state = peekState(id)
  return state !== undefined && state.checkedSet ? state.checked : getAttributeValue(id, 'checked') !== null
}

export function isRadioNavigationTarget(id: number): boolean {
  if (!isHTML(id, 'input') || inputType(id) !== 'radio') {
    return true
  }
  const group = radioGroup(id, true).filter((radio) => !isDisabled(radio))
  return group.length === 0 || (group.find(isChecked) ?? group[0]) === id
}

export function nextRadio(id: number, forward: boolean): number {
  if (!isHTML(id, 'input') || inputType(id) !== 'radio') {
    return 0
  }
  const group = radioGroup(id, true).filter((radio) => radio === id || !isDisabled(radio))
  const index = group.indexOf(id)
  const next = group[(index + (forward ? 1 : group.length - 1)) % group.length]
  return next === undefined || next === id ? 0 : next
}

export function checkRadio(R: Realm, id: number): void {
  if (isChecked(id)) {
    return
  }
  setChecked(id, true, true)
  fire(R, wrap(id)!, 'input', { bubbles: true, composed: true })
  fire(R, wrap(id)!, 'change', { bubbles: true })
}

const radioGroups = { tree: -1, attributes: -1, roots: new Map<number, Map<string, number[]>>() }

function radioGroupsIn(root: number): Map<string, number[]> {
  if (radioGroups.tree !== treeVersion() || radioGroups.attributes !== currentAttributeVersion()) {
    radioGroups.tree = treeVersion()
    radioGroups.attributes = currentAttributeVersion()
    radioGroups.roots.clear()
  }
  let groups = radioGroups.roots.get(root)
  if (groups === undefined) {
    groups = new Map()
    for (let node = root; node !== 0; node = following(node, root)) {
      const name = isHTML(node, 'input') && inputType(node) === 'radio' ? getAttributeValue(node, 'name') : null
      if (name !== null && name !== '') {
        const key = `${formOwner(node)} ${name}`
        const group = groups.get(key)
        if (group === undefined) {
          groups.set(key, [node])
        } else {
          group.push(node)
        }
      }
    }
    radioGroups.roots.set(root, groups)
  }
  return groups
}

function radioGroup(id: number, self = false): number[] {
  const name = getAttributeValue(id, 'name')
  if (name === null || name === '') {
    return []
  }
  const group = radioGroupsIn(rootOf(id)).get(`${formOwner(id)} ${name}`) ?? []
  return self ? group : group.filter((node) => node !== id)
}

export function radiosInserted(root: number): void {
  if (kindOf(root) !== ELEMENT_NODE) {
    return
  }
  const radios = isHTML(root, 'input') ? [root] : (binding.querySelectorAll(root, 'input[type=radio i]') ?? [])
  for (const id of radios) {
    const changed = (read(id, KIND) & CONNECTED) !== 0 || formOwner(id) !== 0
    if (changed && inputType(id) === 'radio' && isChecked(id)) {
      setChecked(id, true, peekState(id)?.dirtyChecked ?? false)
    }
  }
}

export function setChecked(id: number, checked: boolean, dirty: boolean): void {
  const state = controlState(id)
  state.checked = checked
  state.checkedSet = true
  if (dirty) {
    state.dirtyChecked = true
  }
  if (checked && inputType(id) === 'radio') {
    enableMutationLog()
    for (const other of radioGroup(id)) {
      const otherState = controlState(other)
      otherState.checked = false
      otherState.checkedSet = true
    }
  }
}

function initializeChecked(id: number): void {
  const state = controlState(id)
  if (!state.checkedSet) {
    state.checked = getAttributeValue(id, 'checked') !== null
    state.checkedSet = true
  }
}

const LISTED = ['button', 'fieldset', 'input', 'object', 'output', 'select', 'textarea']
const LABELABLE = ['button', 'input', 'meter', 'output', 'progress', 'select', 'textarea']
const RESETTABLE = ['input', 'output', 'select', 'textarea']

const isListed = (id: number): boolean => isHTML(id, ...LISTED) || isCustomFormAssociated(id)

export function formOwner(id: number): number {
  const formId = getAttributeValue(id, 'form')
  if (formId !== null && isListed(id) && (read(id, KIND) & CONNECTED) !== 0) {
    let root = id
    for (let parent = parentOf(root); parent !== 0; parent = parentOf(parent)) {
      root = parent
    }
    const candidate = resolveReferenceTarget(binding.elementById(root, formId))
    return candidate !== 0 && isHTML(candidate, 'form') ? candidate : 0
  }
  for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'form')) {
      return ancestor
    }
  }
  return 0
}

export function isDisabled(id: number): boolean {
  if (
    !isHTML(id, 'button', 'input', 'select', 'textarea', 'fieldset', 'optgroup', 'option') &&
    !isFormAssociatedCustomElement(id)
  ) {
    return false
  }
  if (getAttributeValue(id, 'disabled') !== null) {
    return true
  }
  if (isHTML(id, 'option')) {
    for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
      if (isHTML(ancestor, 'select', 'hr', 'datalist', 'option')) {
        return false
      }
      if (isHTML(ancestor, 'optgroup')) {
        return getAttributeValue(ancestor, 'disabled') !== null
      }
    }
    return false
  }
  for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'fieldset') && getAttributeValue(ancestor, 'disabled') !== null) {
      let legend = 0
      for (const child of childrenOf(ancestor)) {
        if (isHTML(child, 'legend')) {
          legend = child
          break
        }
      }
      if (legend === 0 || !isInclusiveAncestor(legend, id)) {
        return true
      }
    }
  }
  return false
}

export function labeledControl(label: number): number {
  const target = getAttributeValue(label, 'for')
  if (target !== null) {
    let root = label
    for (let parent = parentOf(root); parent !== 0; parent = parentOf(parent)) {
      root = parent
    }
    const candidate = resolveReferenceTarget(binding.elementById(root, target))
    return candidate !== 0 && isLabelable(candidate) ? candidate : 0
  }
  for (let node = following(label, label); node !== 0; node = following(node, label)) {
    const candidate = resolveReferenceTarget(node)
    if (candidate !== 0 && isLabelable(candidate)) {
      return candidate
    }
  }
  return 0
}

const isLabelable = (id: number): boolean =>
  (isHTML(id, ...LABELABLE) && !(isHTML(id, 'input') && inputType(id) === 'hidden')) ||
  isFormAssociatedCustomElement(id)

export function labelsOf(id: number): number[] {
  if (!isLabelable(id)) {
    return []
  }
  return [...referenceScope(id)].filter((node) => isHTML(node, 'label') && labeledControl(node) === id)
}

function* referenceScope(id: number): Generator<number> {
  const scopes = new Set<number>()
  let root = rootOf(id)
  for (let host = shadowHost(root); host !== 0; host = shadowHost(root)) {
    scopes.add(root)
    root = rootOf(host)
  }
  function* walk(tree: number, include: boolean): Generator<number> {
    for (let node = tree; node !== 0; node = following(node, tree)) {
      if (include) {
        yield node
      }
      const shadow = scopes.size > 0 && kindOf(node) === ELEMENT_NODE ? binding.shadowRoot(node) : 0
      if (scopes.has(shadow)) {
        yield* walk(shadow, true)
      }
    }
  }
  yield* walk(root, scopes.size === 0 || kindOf(root) === DOCUMENT_NODE)
}

export function labelsList(R: Realm, id: number): object {
  const extra = NodeImpl.extra(Platform.unwrap(wrap(id)!) as NodeImpl)
  return (extra.labels ??= liveNodeList(R, IFACE.NodeList, () => labelsOf(id))) as object
}

function textareaDefault(id: number): string {
  let text = ''
  for (const child of childrenOf(id)) {
    if (kindOf(child) === TEXT_NODE) {
      text += binding.data(child)
    }
  }
  return text
}

const normalizeNewlines = (value: string): string => value.replace(/\r\n?/g, '\n')

export function textareaValue(id: number): string {
  const state = peekState(id)
  if (state !== undefined && state.dirtyValue) {
    return state.value
  }
  return normalizeNewlines(textareaDefault(id))
}

function optionsOf(select: number): number[] {
  const options: number[] = []
  let node = following(select, select)
  while (node !== 0) {
    if (isHTML(node, 'option')) {
      options.push(node)
    }
    const skip =
      isHTML(node, 'select', 'hr', 'option', 'datalist', 'selectedcontent') ||
      (isHTML(node, 'optgroup') && optgroupBetween(node, select))
    node = skip ? followingSkippingChildren(node, select) : following(node, select)
  }
  return options
}

function optgroupBetween(node: number, select: number): boolean {
  for (let ancestor = parentOf(node); ancestor !== select && ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'optgroup')) {
      return true
    }
  }
  return false
}

function selectOf(option: number, optgroups = 0): number {
  for (let ancestor = parentOf(option); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'select')) {
      return ancestor
    }
    if (isHTML(ancestor, 'hr', 'option', 'datalist') || (isHTML(ancestor, 'optgroup') && ++optgroups > 1)) {
      return 0
    }
  }
  return 0
}

export const isMultiple = (select: number): boolean => getAttributeValue(select, 'multiple') !== null

export const displaySize = (select: number): number => {
  const size = getAttributeValue(select, 'size')
  const parsed = size === null ? Number.NaN : Number.parseInt(size, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : isMultiple(select) ? 4 : 1
}

export const rendersAsDropDown = (select: number): boolean => !isMultiple(select) && displaySize(select) === 1

function setSelected(option: number, selected: boolean): void {
  if (selected) {
    enableMutationLog()
  }
  const state = controlState(option)
  if (state.selected !== selected || !state.selectedSet) {
    bumpAttributeVersion()
  }
  state.selected = selected
  state.selectedSet = true
}

const optionSelected = (option: number): boolean => {
  const state = peekState(option)
  return state !== undefined && state.selectedSet ? state.selected : getAttributeValue(option, 'selected') !== null
}

const selectednessKey = (select: number, options: number[]): string =>
  `${isMultiple(select)} ${displaySize(select)} ${options.map((option) => (isDisabled(option) ? -option : option))}`

export function runSelectedness(select: number): void {
  const options = optionsOf(select)
  controlState(select).settled = selectednessKey(select, options)
  if (isMultiple(select)) {
    return
  }
  const selected = options.filter(optionSelected)
  if (selected.length === 0 && displaySize(select) === 1) {
    const first = options.find((option) => !isDisabled(option))
    if (first !== undefined) {
      for (const option of options) {
        setSelected(option, option === first)
      }
    }
  } else if (selected.length > 1) {
    const last = selected[selected.length - 1]
    for (const option of options) {
      setSelected(option, option === last)
    }
  }
}

function settleSelectedness(select: number): void {
  if (peekState(select)?.settled !== selectednessKey(select, optionsOf(select))) {
    runSelectedness(select)
  }
}

export const isOptionSelected = (option: number): boolean => {
  const select = selectOf(option)
  if (select !== 0) {
    settleSelectedness(select)
  }
  return optionSelected(option)
}

export function selectOption(select: number, target: number): void {
  settleSelectedness(select)
  for (const option of optionsOf(select)) {
    if (option === target) {
      setSelected(option, true)
      controlState(option).dirtySelected = true
    } else if (!isMultiple(select)) {
      setSelected(option, false)
    }
  }
}

export function optionText(id: number): string {
  let text = ''
  for (let node = following(id, id); node !== 0; node = following(node, id)) {
    if (kindOf(node) === TEXT_NODE) {
      let ancestor = parentOf(node)
      let skip = false
      while (ancestor !== id && ancestor !== 0) {
        if (isHTML(ancestor, 'script') || (namespaceOf(ancestor) === 2 && elementLocalName(ancestor) === 'script')) {
          skip = true
          break
        }
        ancestor = parentOf(ancestor)
      }
      if (!skip) {
        text += binding.data(node)
      }
    }
  }
  return text.replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '')
}

const optionValue = (id: number): string => getAttributeValue(id, 'value') ?? optionText(id)

function selectValue(select: number): string {
  const option = optionsOf(select).find(isOptionSelected)
  return option === undefined ? '' : optionValue(option)
}

export function selectedOptionOf(select: number): number {
  return optionsOf(select).find(isOptionSelected) ?? 0
}

function selectedIndex(select: number): number {
  return optionsOf(select).findIndex(isOptionSelected)
}

function selectedContentSelect(id: number): number {
  let select = 0
  for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'option', 'selectedcontent') || (select !== 0 && isHTML(ancestor, 'select'))) {
      return 0
    }
    if (isHTML(ancestor, 'select')) {
      select = ancestor
    }
  }
  return select
}

function updateSelectedContent(R: Realm, select: number, selectedContent: number): void {
  pendingSelectedContents.delete(selectedContent)
  const option = optionsOf(select).find(isOptionSelected)
  if (option === undefined) {
    mutations.replaceAll(R, 0, selectedContent)
    return
  }
  const fragment = binding.createDocumentFragment(ownerDocumentOf(option))
  for (const child of childrenOf(option)) {
    mutations.append(R, mutations.clone(R, child, true), fragment)
  }
  mutations.replaceAll(R, fragment, selectedContent)
}

const selectedContentsOf = (select: number): number[] =>
  Array.from(binding.querySelectorAll(select, 'selectedcontent') ?? []).filter(
    (id) => isHTML(id, 'selectedcontent') && selectedContentSelect(id) === select,
  )

export function updateSelectedContents(R: Realm, select: number): void {
  pendingSelects.delete(select)
  if (isMultiple(select)) {
    return
  }
  for (const selectedContent of selectedContentsOf(select)) {
    updateSelectedContent(R, select, selectedContent)
  }
}

const selectedOptions = (select: number): string => optionsOf(select).filter(optionSelected).join()

function selectionChanged(select: number): boolean {
  const before = selectedOptions(select)
  runSelectedness(select)
  return selectedOptions(select) !== before
}

function resetSelectedness(R: Realm, select: number, changed: boolean, mutate: () => void): void {
  const before = selectedOptions(select)
  mutate()
  runSelectedness(select)
  if (changed || selectedOptions(select) !== before) {
    updateSelectedContents(R, select)
  }
}

const pendingChanges = new Set<number>()

export function setUserValidity(id: number, value: boolean): void {
  if (isHTML(id, 'input', 'select', 'textarea') && (value || peekState(id) !== undefined)) {
    const state = controlState(id)
    state.userValidity = value
    state.userInput = false
  }
}

export function noteUserInput(id: number, committed: boolean): void {
  if (committed) {
    pendingChanges.delete(id)
  } else if (isHTML(id, 'textarea') || (isHTML(id, 'input') && TEXT_ENTRY.has(inputType(id)))) {
    pendingChanges.add(id)
    controlState(id).userEdited = true
  }
  if (committed || !isHTML(id, 'input', 'textarea')) {
    setUserValidity(id, true)
  } else {
    controlState(id).userInput = true
  }
}

export function commitUserInput(R: Realm, id: number): void {
  if (pendingChanges.delete(id)) {
    fire(R, wrap(id)!, 'change', { bubbles: true })
  }
  if (peekState(id)?.userInput === true) {
    setUserValidity(id, true)
  }
}

export function stepSelect(R: Realm, select: number, forward: boolean): void {
  if (!isHTML(select, 'select') || isMultiple(select) || isDisabled(select)) {
    return
  }
  const options = optionsOf(select).filter((option) => !isDisabled(option))
  const index = options.findIndex(isOptionSelected)
  const next = index === -1 ? options[forward ? 0 : options.length - 1] : options[index + (forward ? 1 : -1)]
  if (next === undefined) {
    return
  }
  selectOption(select, next)
  updateSelectedContents(R, select)
  fire(R, wrap(select)!, 'input', { bubbles: true, composed: true })
  fire(R, wrap(select)!, 'change', { bubbles: true })
}

const pendingSelects = new Set<number>()
const pendingSelectedContents = new Set<number>()
const insertedRoots: number[] = []

function queueSelectUpdate(select: number): void {
  if (pendingSelects.has(select)) {
    return
  }
  pendingSelects.add(select)
  queueMicrotask(() => {
    if (pendingSelects.has(select)) {
      updateSelectedContents(realmOfNode(select), select)
    }
  })
}

export function selectedContentInserted(node: number): void {
  if (kindOf(node) === ELEMENT_NODE) {
    insertedRoots.push(node)
  }
}

export function selectedContentConnected(id: number): void {
  enableMutationLog()
  insertedRoots.push(id)
}

const optionsAndSelectedContents = (root: number): number[] => [
  ...(isHTML(root, 'option', 'selectedcontent') ? [root] : []),
  ...(firstChildOf(root) === 0 ? [] : (binding.querySelectorAll(root, 'option, selectedcontent') ?? [])),
]

export function selectedContentRemoved(node: number, parent: number): void {
  if (kindOf(node) !== ELEMENT_NODE) {
    return
  }
  const select = isHTML(parent, 'select') ? parent : selectOf(parent)
  if (select === 0) {
    return
  }
  const removed = optionsAndSelectedContents(node).filter((id) => isHTML(id, 'option'))
  if (removed.length > 0 && (removed.some(optionSelected) || selectionChanged(select))) {
    queueSelectUpdate(select)
  }
}

export function selectedContentMoved(node: number): void {
  if (kindOf(node) !== ELEMENT_NODE) {
    return
  }
  for (const id of optionsAndSelectedContents(node)) {
    if (isHTML(id, 'option')) {
      const select = selectOf(id)
      if (select !== 0 && !isInclusiveAncestor(node, select) && (optionSelected(id) || selectionChanged(select))) {
        queueSelectUpdate(select)
      }
      continue
    }
    const select = selectedContentSelect(id)
    if (select === 0 || isMultiple(select) || isInclusiveAncestor(node, select) || pendingSelectedContents.has(id)) {
      continue
    }
    pendingSelectedContents.add(id)
    queueMicrotask(() => {
      const current = selectedContentSelect(id)
      if (pendingSelectedContents.delete(id) && current !== 0 && !isMultiple(current)) {
        updateSelectedContent(realmOfNode(id), current, id)
      }
    })
  }
}

export function flushSelectedContent(R: Realm): void {
  if (insertedRoots.length === 0) {
    return
  }
  const roots = insertedRoots.splice(0)
  const seen = new Set<number>()
  const batches = roots.map((root) =>
    optionsAndSelectedContents(root).filter((id) => !seen.has(id) && seen.add(id) !== undefined),
  )
  const changed = new Map<number, boolean>()
  const winners = new Map<number, number>()
  for (const option of batches.flat()) {
    const select = isHTML(option, 'option') ? selectOf(option) : 0
    if (select !== 0 && !isMultiple(select) && optionSelected(option)) {
      winners.set(select, option)
    }
  }
  for (const [select, winner] of winners) {
    for (const other of optionsOf(select)) {
      if (other !== winner && optionSelected(other)) {
        setSelected(other, false)
        changed.set(select, true)
      }
    }
  }
  roots.forEach((root, index) => {
    const later = roots.slice(index + 1)
    for (const option of batches[index]) {
      const select = isHTML(option, 'option') ? selectOf(option) : 0
      if (select === 0 || isInclusiveAncestor(root, select)) {
        continue
      }
      if (!changed.has(select)) {
        changed.set(select, selectionChanged(select))
      }
      const present = selectedContentsOf(select).some((id) => !later.some((other) => isInclusiveAncestor(other, id)))
      if (present && (changed.get(select) || isOptionSelected(option))) {
        queueSelectUpdate(select)
      }
    }
  })
  for (const id of batches.flat()) {
    if ((read(id, KIND) & CONNECTED) === 0) {
      continue
    }
    if (isHTML(id, 'option')) {
      const select = selectOf(id)
      if (select !== 0 && pendingSelects.has(select)) {
        updateSelectedContents(R, select)
      }
      continue
    }
    const select = selectedContentSelect(id)
    if (select !== 0 && !isMultiple(select) && !pendingSelects.has(select)) {
      updateSelectedContent(R, select, id)
    }
  }
}

export function resetControl(R: Realm, id: number): void {
  setUserValidity(id, false)
  if (isHTML(id, 'input')) {
    const state = controlState(id)
    state.dirtyValue = false
    state.dirtyChecked = false
    state.value = sanitize(inputType(id), getAttributeValue(id, 'value') ?? '', id)
    state.checked = getAttributeValue(id, 'checked') !== null
    state.files = null
  } else if (isHTML(id, 'textarea')) {
    const state = controlState(id)
    state.dirtyValue = false
    state.value = normalizeNewlines(textareaDefault(id))
  } else if (isHTML(id, 'select')) {
    for (const option of optionsOf(id)) {
      setSelected(option, getAttributeValue(option, 'selected') !== null)
      controlState(option).dirtySelected = false
    }
    runSelectedness(id)
    updateSelectedContents(R, id)
  } else if (isHTML(id, 'output')) {
    const state = controlState(id)
    if (state.dirtyValue) {
      state.dirtyValue = false
      mutations.replaceAllWithText(R, id, state.value)
    }
  }
}

const submittableElements = (form: number): number[] =>
  [...referenceScope(form)].filter((node) => isListed(node) && formOwner(node) === form)

export function isCandidateForValidation(id: number): boolean {
  if (isDisabled(id)) {
    return false
  }
  if (isFormAssociatedCustomElement(id)) {
    if (getAttributeValue(id, 'readonly') !== null) {
      return false
    }
  } else if (!isHTML(id, 'input', 'select', 'textarea', 'button')) {
    return false
  }
  if (isHTML(id, 'input')) {
    const type = inputType(id)
    if (type === 'hidden' || type === 'reset' || type === 'button') {
      return false
    }
    if (getAttributeValue(id, 'readonly') !== null) {
      return false
    }
  }
  if (isHTML(id, 'button')) {
    const type = asciiLowercase(getAttributeValue(id, 'type') ?? 'submit')
    if (type === 'reset' || type === 'button') {
      return false
    }
  }
  if (isHTML(id, 'textarea') && getAttributeValue(id, 'readonly') !== null) {
    return false
  }
  for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'datalist')) {
      return false
    }
  }
  return true
}

interface Validity {
  valueMissing: boolean
  typeMismatch: boolean
  patternMismatch: boolean
  tooLong: boolean
  tooShort: boolean
  rangeUnderflow: boolean
  rangeOverflow: boolean
  stepMismatch: boolean
  badInput: boolean
  customError: boolean
}

const NO_ERRORS: Validity = {
  valueMissing: false,
  typeMismatch: false,
  patternMismatch: false,
  tooLong: false,
  tooShort: false,
  rangeUnderflow: false,
  rangeOverflow: false,
  stepMismatch: false,
  badInput: false,
  customError: false,
}

export function setElementValidity(R: Realm, id: number, flags: Validity, message = ''): void {
  const invalid = Object.values(flags).some(Boolean)
  if (invalid && message === '') {
    throw typeError(R, 'A message is required when a validity flag is set.')
  }
  const state = controlState(id)
  state.validityFlags = { ...flags }
  state.customValidity = invalid ? normalizeNewlines(message) : ''
}

export const elementValidationMessage = (id: number): string => peekState(id)?.customValidity ?? ''

const EMAIL =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/

const isRequired = (id: number): boolean => getAttributeValue(id, 'required') !== null

const isMutable = (id: number): boolean =>
  !isDisabled(id) &&
  (getAttributeValue(id, 'readonly') === null ||
    isHTML(id, 'select') ||
    (isHTML(id, 'input') && !TEXT_ENTRY.has(inputType(id))))

function patternRegExp(id: number): RegExp | null {
  const pattern = getAttributeValue(id, 'pattern')
  if (pattern === null) {
    return null
  }
  try {
    new RegExp(pattern, 'v')
    return new RegExp(`^(?:${pattern})$`, 'v')
  } catch {
    return null
  }
}

function validityOf(id: number): Validity {
  if (isFormAssociatedCustomElement(id)) {
    return { ...NO_ERRORS, ...peekState(id)?.validityFlags }
  }
  const result: Validity = {
    valueMissing: false,
    typeMismatch: false,
    patternMismatch: false,
    tooLong: false,
    tooShort: false,
    rangeUnderflow: false,
    rangeOverflow: false,
    stepMismatch: false,
    badInput: false,
    customError: (peekState(id)?.customValidity ?? '') !== '',
  }
  const required = getAttributeValue(id, 'required') !== null
  if (isHTML(id, 'input')) {
    const type = inputType(id)
    const value = inputValue(id)
    if (type === 'radio') {
      const group = [id, ...radioGroup(id)]
      result.valueMissing = group.some(isRequired) && !group.some(isChecked)
    } else if (required) {
      if (type === 'checkbox') {
        result.valueMissing = !isChecked(id)
      } else if (type === 'file') {
        const files = peekState(id)?.files as { length: number } | null | undefined
        result.valueMissing = files === null || files === undefined || files.length === 0
      } else if (valueMode(type) === 'value') {
        result.valueMissing = isMutable(id) && value === ''
      }
    }
    if (value !== '') {
      if (type === 'email') {
        const addresses = getAttributeValue(id, 'multiple') !== null ? value.split(',') : [value]
        result.typeMismatch = addresses.some((address) => !EMAIL.test(address))
      } else if (type === 'url') {
        try {
          new URL(value)
        } catch {
          result.typeMismatch = true
        }
      }
      const regex = patternRegExp(id)
      if (regex !== null && ['text', 'search', 'url', 'tel', 'email', 'password'].includes(type)) {
        const values = type === 'email' && getAttributeValue(id, 'multiple') !== null ? value.split(',') : [value]
        result.patternMismatch = values.some((item) => !regex.test(item))
      }
      const state = peekState(id)
      if (state !== undefined && state.dirtyValue && state.userEdited) {
        const maxLength = parseNonNegativeInteger(getAttributeValue(id, 'maxlength') ?? '')
        const minLength = parseNonNegativeInteger(getAttributeValue(id, 'minlength') ?? '')
        result.tooLong = maxLength !== null && value.length > maxLength
        result.tooShort = minLength !== null && value.length < minLength
      }
      const input = NUMERIC_INPUTS[type]
      const number = input?.parse(value) ?? null
      if (input !== undefined && number !== null) {
        const [min, max] = inputLimits(id, type, input)
        if (type === 'time' && min !== null && max !== null && min > max) {
          result.rangeUnderflow = result.rangeOverflow = number > max && number < min
        } else {
          result.rangeUnderflow = min !== null && number < min
          result.rangeOverflow = max !== null && number > max
        }
        const step = allowedStep(id, input)
        result.stepMismatch = step !== null && !isStepAligned(number, stepBase(id, input), step)
      }
    }
  } else if (isHTML(id, 'textarea')) {
    const value = textareaValue(id)
    result.valueMissing = required && isMutable(id) && value === ''
    const state = peekState(id)
    if (state !== undefined && state.dirtyValue && state.userEdited) {
      const maxLength = parseNonNegativeInteger(getAttributeValue(id, 'maxlength') ?? '')
      const minLength = parseNonNegativeInteger(getAttributeValue(id, 'minlength') ?? '')
      result.tooLong = maxLength !== null && value.length > maxLength
      result.tooShort = value !== '' && minLength !== null && value.length < minLength
    }
  } else if (isHTML(id, 'select')) {
    if (required && !isMultiple(id) && displaySize(id) === 1) {
      const options = optionsOf(id)
      const index = selectedIndex(id)
      const placeholder =
        options[0] !== undefined && optionValue(options[0]) === '' && !optgroupBetween(options[0], id) ? options[0] : 0
      result.valueMissing = index === -1 || (placeholder !== 0 && options[index] === placeholder)
    } else if (required) {
      result.valueMissing = selectedIndex(id) === -1
    }
  }
  return result
}

const isValid = (validity: Validity): boolean => !Object.values(validity).some(Boolean)

function validationMessage(id: number): string {
  if (!isCandidateForValidation(id)) {
    return ''
  }
  const validity = validityOf(id)
  if (validity.customError) {
    return peekState(id)!.customValidity
  }
  if (validity.valueMissing) {
    return 'Please fill out this field.'
  }
  if (validity.typeMismatch) {
    return inputType(id) === 'email' ? 'Please enter an email address.' : 'Please enter a URL.'
  }
  if (validity.patternMismatch) {
    return 'Please match the requested format.'
  }
  if (validity.tooLong) {
    return 'Please shorten this text.'
  }
  if (validity.tooShort) {
    return 'Please lengthen this text.'
  }
  if (validity.rangeUnderflow) {
    return `Value must be greater than or equal to ${getAttributeValue(id, 'min')}.`
  }
  if (validity.rangeOverflow) {
    return `Value must be less than or equal to ${getAttributeValue(id, 'max')}.`
  }
  if (validity.stepMismatch) {
    return 'Please enter a valid value.'
  }
  return ''
}

export function checkValidity(R: Realm, id: number): boolean {
  if (!isCandidateForValidation(id) || isValid(validityOf(id))) {
    return true
  }
  fire(R, wrap(id)!, 'invalid', { cancelable: true })
  return false
}

class ValidityStateImpl extends StateImpl<{ element: number }> {}

const validityElement = (self: Platform): number => StateImpl.state(self as ValidityStateImpl).element

const validityGetter = (key: keyof Validity) => (_: Realm, self: Platform) => validityOf(validityElement(self))[key]

const ValidityState = {
  get_valueMissing: validityGetter('valueMissing'),
  get_typeMismatch: validityGetter('typeMismatch'),
  get_patternMismatch: validityGetter('patternMismatch'),
  get_tooLong: validityGetter('tooLong'),
  get_tooShort: validityGetter('tooShort'),
  get_rangeUnderflow: validityGetter('rangeUnderflow'),
  get_rangeOverflow: validityGetter('rangeOverflow'),
  get_stepMismatch: validityGetter('stepMismatch'),
  get_badInput: validityGetter('badInput'),
  get_customError: validityGetter('customError'),
  get_valid: (_: Realm, self: Platform) => isValid(validityOf(validityElement(self))),
}

const AUTOFILL_FIELDS = new Set(
  'name honorific-prefix given-name additional-name family-name honorific-suffix nickname username new-password current-password one-time-code organization-title organization street-address address-line1 address-line2 address-line3 address-level4 address-level3 address-level2 address-level1 country country-name postal-code cc-name cc-given-name cc-additional-name cc-family-name cc-number cc-exp cc-exp-month cc-exp-year cc-csc cc-type transaction-currency transaction-amount language bday bday-day bday-month bday-year sex url photo'.split(
    ' ',
  ),
)
const CONTACT_FIELDS = new Set(
  'tel tel-country-code tel-national tel-area-code tel-local tel-local-prefix tel-local-suffix tel-extension email impp'.split(
    ' ',
  ),
)
const CONTACT_HINTS = new Set(['home', 'work', 'mobile', 'fax', 'pager'])

function autofillValue(id: number): string {
  const tokens = asciiLowercase(getAttributeValue(id, 'autocomplete') ?? '')
    .split(/[\t\n\f\r ]+/)
    .filter((token) => token !== '')
  if (tokens.length === 1 && (tokens[0] === 'on' || tokens[0] === 'off')) {
    return isHTML(id, 'input') && inputType(id) === 'hidden' ? '' : tokens[0]
  }
  if (tokens.length === 1 && tokens[0] === 'webauthn') {
    return 'webauthn'
  }
  let index = tokens.length - (tokens.at(-1) === 'webauthn' ? 2 : 1)
  const field = tokens[index--] ?? ''
  if (!AUTOFILL_FIELDS.has(field) && !CONTACT_FIELDS.has(field)) {
    return ''
  }
  if (CONTACT_FIELDS.has(field) && CONTACT_HINTS.has(tokens[index])) {
    index--
  }
  if (tokens[index] === 'shipping' || tokens[index] === 'billing') {
    index--
  }
  if (index === 0 && tokens[0].startsWith('section-')) {
    index--
  }
  return index === -1 ? tokens.join(' ') : ''
}

function actionURL(id: number, name: string): string {
  const action = getAttributeValue(id, name)
  const document = ownerDocumentOf(id)
  if (action === null || action === '') {
    return documentState(document).url
  }
  return parseURL(document, action)?.href ?? action
}

const submitterAttributes = {
  get_formAction: (_: Realm, self: Platform) => actionURL(idOfSelf(self), 'formaction'),
  get_formEnctype(_: Realm, self: Platform): string {
    const value = getAttributeValue(idOfSelf(self), 'formenctype')
    return value === null ? '' : formEnctype(value)
  },
  set_formEnctype: (R: Realm, self: Platform, value: string) =>
    setAttributeValue(R, idOfSelf(self), 'formenctype', value),
  get_formMethod(_: Realm, self: Platform): string {
    const value = getAttributeValue(idOfSelf(self), 'formmethod')
    return value === null ? '' : formMethod(value)
  },
  set_formMethod: (R: Realm, self: Platform, value: string) =>
    setAttributeValue(R, idOfSelf(self), 'formmethod', value),
}

const inputImageDimension = (self: Platform, name: 'width' | 'height'): number =>
  inputType(idOfSelf(self)) === 'image' ? imageDimension(idOfSelf(self), name) : 0

export const validityStateOf = (R: Realm, id: number, owner: object): object =>
  tie(create(R, IFACE.ValidityState, ValidityStateImpl, [{ element: id }]), owner)

const validation = {
  get_willValidate: (_: Realm, self: Platform) => isCandidateForValidation(idOfSelf(self)),
  get_validity(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl)
    return (extra.validity ??= validityStateOf(R, idOfSelf(self), self)) as object
  },
  get_validationMessage: (_: Realm, self: Platform) => validationMessage(idOfSelf(self)),
  checkValidity: (R: Realm, self: Platform) => checkValidity(R, idOfSelf(self)),
  reportValidity: (R: Realm, self: Platform) => checkValidity(R, idOfSelf(self)),
  setCustomValidity(_: Realm, self: Platform, error: string): void {
    controlState(idOfSelf(self)).customValidity = normalizeNewlines(error)
  },
  get_form: (_: Realm, self: Platform) => wrap(retarget(formOwner(idOfSelf(self)), idOfSelf(self))),
  get_labels(R: Realm, self: Platform): object | null {
    const id = idOfSelf(self)
    return isLabelable(id) ? labelsList(R, id) : null
  },
}

function selectionTarget(R: Realm, id: number): ControlState {
  const state = selectionInfo(id)
  if (state === null) {
    throw domException(R, 'InvalidStateError', 'The input element does not support selection.')
  }
  return state
}

function selectionInfo(id: number): ControlState | null {
  if (isHTML(id, 'input') && !SELECTION_TYPES.has(inputType(id))) {
    return null
  }
  const state = controlState(id)
  const length = controlValue(id).length
  state.selectionStart = Math.min(state.selectionStart, length)
  state.selectionEnd = Math.min(state.selectionEnd, length)
  return state
}

export const controlValue = (id: number): string => (isHTML(id, 'textarea') ? textareaValue(id) : inputValue(id))

function setSelectionRange(R: Realm, id: number, start: number, end: number, direction: string | undefined): void {
  const state = selectionTarget(R, id)
  state.selectionSet = true
  const length = controlValue(id).length
  const clampedEnd = Math.min(end, length)
  const clampedStart = Math.min(start, clampedEnd)
  updateSelection(
    R,
    id,
    state,
    clampedStart,
    clampedEnd,
    direction === 'forward' || direction === 'backward' ? direction : 'none',
  )
}

function updateSelection(
  R: Realm,
  id: number,
  state: ControlState,
  start: number,
  end: number,
  direction: ControlState['selectionDirection'],
): void {
  if (state.selectionStart !== start || state.selectionEnd !== end || state.selectionDirection !== direction) {
    state.selectionStart = start
    state.selectionEnd = end
    state.selectionDirection = direction
    queueSelectEvent(R, id)
  }
}

function queueSelectEvent(R: Realm, id: number): void {
  const element = wrap(id)!
  hooks.setTimeout(R, () => fire(R, element, 'select', { bubbles: true }), 0)
}

function setRangeText(
  R: Realm,
  id: number,
  replacement: string,
  start?: number,
  end?: number,
  mode = 'preserve',
): void {
  const state = selectionTarget(R, id)
  const value = controlValue(id)
  if (isHTML(id, 'textarea')) {
    replacement = normalizeNewlines(replacement)
  }
  let rangeStart = start ?? state.selectionStart
  let rangeEnd = end ?? state.selectionEnd
  if (start !== undefined && end !== undefined && start > end) {
    throw domException(R, 'IndexSizeError', 'The start offset is greater than the end offset.')
  }
  rangeStart = Math.min(rangeStart, value.length)
  rangeEnd = Math.min(rangeEnd, value.length)
  let selectionStart = state.selectionStart
  let selectionEnd = state.selectionEnd
  const newValue = value.slice(0, rangeStart) + replacement + value.slice(rangeEnd)
  if (isHTML(id, 'textarea')) {
    state.value = newValue
    state.dirtyValue = true
  } else {
    state.value = sanitize(inputType(id), newValue, id)
    state.dirtyValue = true
  }
  opaqueRangeReplacement(id, value, rangeStart, Math.max(0, rangeEnd - rangeStart), replacement.length)
  const newEnd = rangeStart + replacement.length
  switch (mode) {
    case 'select':
      selectionStart = rangeStart
      selectionEnd = newEnd
      break
    case 'start':
      selectionStart = rangeStart
      selectionEnd = rangeStart
      break
    case 'end':
      selectionStart = newEnd
      selectionEnd = newEnd
      break
    default: {
      const delta = replacement.length - (rangeEnd - rangeStart)
      if (selectionStart > rangeEnd) {
        selectionStart += delta
      } else if (selectionStart > rangeStart) {
        selectionStart = rangeStart
      }
      if (selectionEnd > rangeEnd) {
        selectionEnd += delta
      } else if (selectionEnd > rangeStart) {
        selectionEnd = newEnd
      }
    }
  }
  updateSelection(R, id, state, selectionStart, selectionEnd, 'none')
}

const selectionMembers = {
  select(R: Realm, self: Platform): void {
    const id = idOfSelf(self)
    if (
      isHTML(id, 'input') &&
      !SELECTION_TYPES.has(inputType(id)) &&
      inputType(id) !== 'email' &&
      inputType(id) !== 'number'
    ) {
      return
    }
    const state = controlState(id)
    state.selectionSet = true
    updateSelection(R, id, state, 0, controlValue(id).length, 'none')
  },
  get_selectionStart(_: Realm, self: Platform): number | null {
    return selectionInfo(idOfSelf(self))?.selectionStart ?? null
  },
  set_selectionStart(R: Realm, self: Platform, value: number | null): void {
    const id = idOfSelf(self)
    const state = selectionTarget(R, id)
    const start = value ?? 0
    setSelectionRange(R, id, start, Math.max(start, state.selectionEnd), state.selectionDirection)
  },
  get_selectionEnd(_: Realm, self: Platform): number | null {
    return selectionInfo(idOfSelf(self))?.selectionEnd ?? null
  },
  set_selectionEnd(R: Realm, self: Platform, value: number | null): void {
    const id = idOfSelf(self)
    const state = selectionTarget(R, id)
    setSelectionRange(R, id, state.selectionStart, value ?? 0, state.selectionDirection)
  },
  get_selectionDirection(_: Realm, self: Platform): string | null {
    return selectionInfo(idOfSelf(self))?.selectionDirection ?? null
  },
  set_selectionDirection(R: Realm, self: Platform, value: string | null): void {
    const id = idOfSelf(self)
    const state = selectionTarget(R, id)
    setSelectionRange(R, id, state.selectionStart, state.selectionEnd, value ?? undefined)
  },
  setSelectionRange(R: Realm, self: Platform, start: number, end: number, direction: string | undefined): void {
    controlState(idOfSelf(self)).selectionSet = true
    setSelectionRange(R, idOfSelf(self), start, end, direction)
  },
  setRangeText(R: Realm, self: Platform, replacement: string, start?: number, end?: number, mode?: string): void {
    controlState(idOfSelf(self)).selectionSet = true
    setRangeText(R, idOfSelf(self), replacement, start, end, mode)
  },
}

const HTMLInputElement = {
  ...validation,
  ...selectionMembers,
  get_type: (_: Realm, self: Platform) => inputType(idOfSelf(self)),
  set_type: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'type', value),
  get_value: (_: Realm, self: Platform) => inputValue(idOfSelf(self)),
  set_value: (R: Realm, self: Platform, value: string) => setInputValue(R, idOfSelf(self), value),
  get_checked: (_: Realm, self: Platform) => isChecked(idOfSelf(self)),
  set_checked(_: Realm, self: Platform, value: boolean): void {
    const id = idOfSelf(self)
    initializeChecked(id)
    setChecked(id, value, true)
  },
  get_indeterminate: (_: Realm, self: Platform) => peekState(idOfSelf(self))?.indeterminate ?? false,
  set_indeterminate(_: Realm, self: Platform, value: boolean): void {
    controlState(idOfSelf(self)).indeterminate = value
  },
  get_files(R: Realm, self: Platform): object | null {
    const id = idOfSelf(self)
    if (inputType(id) !== 'file') {
      return null
    }
    const state = controlState(id)
    return (state.files ??= createFileList(R, []))
  },
  set_files(_: Realm, self: Platform, files: object | null): void {
    const id = idOfSelf(self)
    if (inputType(id) === 'file' && files !== null) {
      controlState(id).files = files
    }
  },
  get_valueAsNumber(_: Realm, self: Platform): number {
    const id = idOfSelf(self)
    return NUMERIC_INPUTS[inputType(id)]?.parse(inputValue(id)) ?? Number.NaN
  },
  set_valueAsNumber(R: Realm, self: Platform, value: number): void {
    const id = idOfSelf(self)
    if (value === Infinity || value === -Infinity) {
      throw typeError(R, 'The value is not finite.')
    }
    const input = NUMERIC_INPUTS[inputType(id)]
    if (input === undefined) {
      throw domException(R, 'InvalidStateError', 'This input element does not support valueAsNumber.')
    }
    setInputValue(R, id, Number.isNaN(value) ? '' : input.format(value))
  },
  get_valueAsDate(R: Realm, self: Platform): object | null {
    const id = idOfSelf(self)
    const type = inputType(id)
    const number = DATE_INPUTS.has(type) ? NUMERIC_INPUTS[type]!.parse(inputValue(id)) : null
    if (number === null) {
      return null
    }
    const RealmDate = (R.global.Date as DateConstructor | undefined) ?? Date
    return new RealmDate(
      type === 'month' ? utcDate(Math.floor(number / 12) + 1970, ((number % 12) + 12) % 12, 1) : number,
    )
  },
  set_valueAsDate(R: Realm, self: Platform, value: object | null): void {
    const id = idOfSelf(self)
    const type = inputType(id)
    if (!DATE_INPUTS.has(type)) {
      throw domException(R, 'InvalidStateError', 'This input element does not support valueAsDate.')
    }
    let time = Number.NaN
    if (value !== null) {
      try {
        time = Date.prototype.getTime.call(value)
      } catch {
        throw typeError(R, 'The value is not a Date object.')
      }
    }
    if (Number.isNaN(time)) {
      setInputValue(R, id, '')
      return
    }
    const date = new Date(time)
    const number = type === 'month' ? (date.getUTCFullYear() - 1970) * 12 + date.getUTCMonth() : time
    setInputValue(R, id, NUMERIC_INPUTS[type]!.format(number))
  },
  stepUp: (R: Realm, self: Platform, n: number) => stepBy(R, idOfSelf(self), n, true),
  stepDown: (R: Realm, self: Platform, n: number) => stepBy(R, idOfSelf(self), n, false),
  get_list(_: Realm, self: Platform): object | null {
    const id = idOfSelf(self)
    const list = getAttributeValue(id, 'list')
    if (list === null) {
      return null
    }
    let root = id
    for (let parent = parentOf(root); parent !== 0; parent = parentOf(parent)) {
      root = parent
    }
    const candidate = resolveReferenceTarget(binding.elementById(root, list))
    return candidate !== 0 && isHTML(candidate, 'datalist') ? wrap(retarget(candidate, id)) : null
  },
  showPicker: (R: Realm, self: Platform) => showPicker(R, idOfSelf(self)),
  get_width: (_: Realm, self: Platform) => inputImageDimension(self, 'width'),
  get_height: (_: Realm, self: Platform) => inputImageDimension(self, 'height'),
  get_size: (_: Realm, self: Platform) => reflect.unsignedLong(self, 'size', 20, true, undefined),
  set_size: (R: Realm, self: Platform, value: number) =>
    reflect.setUnsignedLong(R, self, 'size', value, 20, true, false),
  get_autocomplete: (_: Realm, self: Platform) => autofillValue(idOfSelf(self)),
  ...submitterAttributes,
}

export const isSteppable = (id: number): boolean => isHTML(id, 'input') && NUMERIC_INPUTS[inputType(id)] !== undefined

export function stepControl(R: Realm, id: number, up: boolean): void {
  const before = inputValue(id)
  try {
    stepBy(R, id, 1, up)
  } catch {
    return
  }
  if (inputValue(id) !== before) {
    fire(R, wrap(id)!, 'input', { bubbles: true, composed: true })
    fire(R, wrap(id)!, 'change', { bubbles: true })
  }
}

function stepBy(R: Realm, id: number, n: number, up: boolean): void {
  const type = inputType(id)
  const input = NUMERIC_INPUTS[type]
  if (input === undefined) {
    throw domException(R, 'InvalidStateError', 'This input element does not support stepping.')
  }
  const step = allowedStep(id, input)
  if (step === null) {
    throw domException(R, 'InvalidStateError', 'The step attribute is "any".')
  }
  const base = stepBase(id, input)
  const [min, max] = inputLimits(id, type, input)
  if (min !== null && max !== null && alignToStep(min, base, step, true) > max) {
    return
  }
  const before = input.parse(inputValue(id)) ?? 0
  let value = isStepAligned(before, base, step)
    ? addSteps(before, step, up ? n : -n)
    : alignToStep(before, base, step, up)
  if (min !== null && value < min) {
    value = alignToStep(min, base, step, true)
  }
  if (max !== null && value > max) {
    value = alignToStep(max, base, step, false)
  }
  if (up ? value < before : value > before) {
    return
  }
  setInputValue(R, id, input.format(value))
}

const HTMLTextAreaElement = {
  ...validation,
  ...selectionMembers,
  get_autocomplete: (_: Realm, self: Platform) => autofillValue(idOfSelf(self)),
  get_type: () => 'textarea',
  get_defaultValue: (_: Realm, self: Platform) => textareaDefault(idOfSelf(self)),
  set_defaultValue: (R: Realm, self: Platform, value: string) => mutations.replaceAllWithText(R, idOfSelf(self), value),
  get_value: (_: Realm, self: Platform) => textareaValue(idOfSelf(self)),
  set_value(_: Realm, self: Platform, value: string): void {
    const id = idOfSelf(self)
    const state = controlState(id)
    const old = textareaValue(id)
    state.value = normalizeNewlines(value)
    state.dirtyValue = true
    state.userEdited = false
    if (old !== state.value) {
      state.selectionStart = state.value.length
      state.selectionEnd = state.value.length
      state.selectionDirection = 'none'
      controlState(id).selectionSet = true
    }
  },
  get_textLength: (_: Realm, self: Platform) => textareaValue(idOfSelf(self)).length,
}

class OptionsCollectionImpl extends HTMLCollectionImpl {}

function isListedOption(id: number, select: number): boolean {
  if (!isHTML(id, 'option') || selectOf(id) !== select) {
    return false
  }
  for (let ancestor = parentOf(id); ancestor !== select; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'selectedcontent')) {
      return false
    }
  }
  return true
}

function optionsCollection(R: Realm, select: number): object {
  return createCollection(R, select, (id) => isListedOption(id, select), {
    iface: IFACE.HTMLOptionsCollection,
  })
}

function selectedOptionsCollection(R: Realm, select: number): object {
  return createCollection(R, select, (id) => isListedOption(id, select) && isOptionSelected(id), {
    attributeSensitive: true,
  })
}

function addOption(R: Realm, select: number, element: object, before: object | number | null): void {
  const id = nodeId(element)
  if (isInclusiveAncestor(id, select)) {
    throw domException(R, 'HierarchyRequestError', 'The element is an ancestor of the select element.')
  }
  let reference = 0
  if (typeof before === 'number') {
    reference = optionsOf(select)[before] ?? 0
  } else if (before !== null) {
    reference = nodeId(before)
  }
  if (reference !== 0 && !isInclusiveAncestor(select, reference)) {
    throw domException(R, 'NotFoundError', 'The reference element is not a descendant of the select element.')
  }
  if (reference === id) {
    return
  }
  const parent = reference === 0 ? select : parentOf(reference)
  mutations.preInsert(R, id, parent, reference)
  runSelectedness(select)
}

function setLength(R: Realm, select: number, length: number): void {
  const options = optionsOf(select)
  if (length > 100000) {
    return
  }
  if (length > options.length) {
    const document = ownerDocumentOf(select)
    for (let i = options.length; i < length; i++) {
      mutations.append(R, binding.createElement(document, 'option'), select)
    }
  } else {
    for (const option of options.slice(length)) {
      mutations.remove(R, option)
    }
  }
  runSelectedness(select)
}

function setOptionAt(R: Realm, select: number, index: number, option: object | null): void {
  const options = optionsOf(select)
  if (option === null) {
    if (options[index] !== undefined) {
      mutations.remove(R, options[index])
    }
    return
  }
  const id = nodeId(option)
  if (index >= options.length) {
    setLength(R, select, index)
    mutations.append(R, id, select)
  } else {
    mutations.replace(R, options[index], id, parentOf(options[index]))
  }
  runSelectedness(select)
}

const HTMLSelectElement = {
  ...validation,
  get_autocomplete: (_: Realm, self: Platform) => autofillValue(idOfSelf(self)),
  get_type: (_: Realm, self: Platform) => (isMultiple(idOfSelf(self)) ? 'select-multiple' : 'select-one'),
  get_options(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl)
    return (extra.options ??= optionsCollection(R, idOfSelf(self))) as object
  },
  get_length: (_: Realm, self: Platform) => optionsOf(idOfSelf(self)).length,
  set_length: (R: Realm, self: Platform, length: number) => setLength(R, idOfSelf(self), length),
  item: (_: Realm, self: Platform, index: number) => wrap(optionsOf(idOfSelf(self))[index] ?? 0),
  indexedGetter: (_: Realm, self: Platform, index: number) => wrap(optionsOf(idOfSelf(self))[index] ?? 0),
  indexedSetter: (R: Realm, self: Platform, index: number, option: object | null) =>
    setOptionAt(R, idOfSelf(self), index, option),
  namedItem(_: Realm, self: Platform, name: string): object | null {
    if (name === '') {
      return null
    }
    const option = optionsOf(idOfSelf(self)).find(
      (id) => getAttributeValue(id, 'id') === name || getAttributeValue(id, 'name') === name,
    )
    return option === undefined ? null : wrap(option)
  },
  add: (R: Realm, self: Platform, element: object, before: object | number | null) =>
    addOption(R, idOfSelf(self), element, before),
  remove(R: Realm, self: Platform, index?: number): void {
    const id = idOfSelf(self)
    if (index === undefined) {
      mutations.remove(R, id)
      return
    }
    const option = optionsOf(id)[index]
    if (option !== undefined) {
      mutations.remove(R, option)
      runSelectedness(id)
    }
  },
  get_selectedOptions(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl)
    return (extra.selectedOptions ??= selectedOptionsCollection(R, idOfSelf(self))) as object
  },
  get_selectedIndex: (_: Realm, self: Platform) => selectedIndex(idOfSelf(self)),
  set_selectedIndex(R: Realm, self: Platform, index: number): void {
    const select = idOfSelf(self)
    settleSelectedness(select)
    const options = optionsOf(select)
    for (let i = 0; i < options.length; i++) {
      setSelected(options[i], i === index)
      if (i === index) {
        controlState(options[i]).dirtySelected = true
      }
    }
    updateSelectedContents(R, select)
  },
  get_value: (_: Realm, self: Platform) => selectValue(idOfSelf(self)),
  set_value(R: Realm, self: Platform, value: string): void {
    const select = idOfSelf(self)
    settleSelectedness(select)
    let found = false
    for (const option of optionsOf(select)) {
      const match = !found && optionValue(option) === value
      setSelected(option, match)
      if (match) {
        controlState(option).dirtySelected = true
        found = true
      }
    }
    updateSelectedContents(R, select)
  },
  showPicker: (R: Realm, self: Platform) => showPicker(R, idOfSelf(self)),
}

const HTMLOptionsCollection = {
  get_length: (_: Realm, self: Platform) => collectionIds(StateImpl.state(self as OptionsCollectionImpl)).length,
  set_length: (R: Realm, self: Platform, length: number) =>
    setLength(R, StateImpl.state(self as OptionsCollectionImpl).root, length),
  indexedSetter: (R: Realm, self: Platform, index: number, option: object | null) =>
    setOptionAt(R, StateImpl.state(self as OptionsCollectionImpl).root, index, option),
  add: (R: Realm, self: Platform, element: object, before: object | number | null) =>
    addOption(R, StateImpl.state(self as OptionsCollectionImpl).root, element, before),
  remove(R: Realm, self: Platform, index: number): void {
    const select = StateImpl.state(self as OptionsCollectionImpl).root
    const option = optionsOf(select)[index]
    if (option !== undefined) {
      mutations.remove(R, option)
      runSelectedness(select)
    }
  },
  get_selectedIndex: (_: Realm, self: Platform) => selectedIndex(StateImpl.state(self as OptionsCollectionImpl).root),
  set_selectedIndex: (R: Realm, self: Platform, index: number) =>
    HTMLSelectElement.set_selectedIndex(
      R,
      Platform.unwrap(wrap(StateImpl.state(self as OptionsCollectionImpl).root)!)!,
      index,
    ),
}

const HTMLOptionElement = {
  get_form(_: Realm, self: Platform): object | null {
    const select = selectOf(idOfSelf(self))
    return select === 0 ? null : wrap(retarget(formOwner(select), idOfSelf(self)))
  },
  get_label(_: Realm, self: Platform): string {
    const id = idOfSelf(self)
    return getAttributeValue(id, 'label') ?? optionText(id)
  },
  get_selected: (_: Realm, self: Platform) => isOptionSelected(idOfSelf(self)),
  set_selected(R: Realm, self: Platform, value: boolean): void {
    const id = idOfSelf(self)
    const select = selectOf(id)
    if (value && select !== 0 && !isMultiple(select)) {
      selectOption(select, id)
    } else {
      setSelected(id, value)
      controlState(id).dirtySelected = true
      if (select !== 0) {
        runSelectedness(select)
      }
    }
    if (select !== 0) {
      updateSelectedContents(R, select)
    }
  },
  get_value: (_: Realm, self: Platform) => optionValue(idOfSelf(self)),
  get_text: (_: Realm, self: Platform) => optionText(idOfSelf(self)),
  set_text: (R: Realm, self: Platform, value: string) => mutations.replaceAllWithText(R, idOfSelf(self), value),
  get_index(_: Realm, self: Platform): number {
    const id = idOfSelf(self)
    const select = selectOf(id)
    return select === 0 ? 0 : optionsOf(select).indexOf(id)
  },
  factory_Option(
    R: Realm,
    _newTarget: Function,
    text: string,
    value: string | undefined,
    defaultSelected: boolean,
    selected: boolean,
  ): object {
    const id = binding.createElement(R.document, 'option')
    if (text !== '') {
      mutations.append(R, binding.createText(R.document, text), id)
    }
    if (value !== undefined) {
      setAttributeValue(R, id, 'value', value)
    }
    if (defaultSelected) {
      setAttributeValue(R, id, 'selected', '')
    }
    setSelected(id, selected)
    return wrap(id)!
  },
}

const buttonType = (id: number): string => {
  const value = asciiLowercase(getAttributeValue(id, 'type') ?? '')
  if (value === 'reset' || value === 'button' || value === 'submit') {
    return value
  }
  const parent = parentOf(id)
  return getAttributeValue(id, 'command') === null &&
    getAttributeValue(id, 'commandfor') === null &&
    (parent === 0 || !isHTML(parent, 'select'))
    ? 'submit'
    : 'button'
}

const HTMLButtonElement = {
  ...validation,
  ...submitterAttributes,
  get_type: (_: Realm, self: Platform) => buttonType(idOfSelf(self)),
}

const formMethod = (value: string | null): string => {
  const lowered = asciiLowercase(value ?? '')
  return lowered === 'post' || lowered === 'dialog' ? lowered : 'get'
}

const formEnctype = (value: string | null): string => {
  const lowered = asciiLowercase(value ?? '')
  return lowered === 'multipart/form-data' || lowered === 'text/plain' ? lowered : 'application/x-www-form-urlencoded'
}

function formElements(R: Realm, form: number): object {
  const filter = (id: number): boolean =>
    isListed(id) && !(isHTML(id, 'input') && inputType(id) === 'image') && formOwner(id) === form
  return createCollection(R, form, filter, {
    iface: IFACE.HTMLFormControlsCollection,
    attributeSensitive: true,
    source: () => [...referenceScope(form)].filter(filter),
  })
}

export function submitForm(R: Realm, form: number, submitter: number, fromMethod: boolean): void {
  if ((read(form, KIND) & CONNECTED) === 0) {
    return
  }
  if (!fromMethod) {
    if (firingSubmissionEvents.has(form)) {
      return
    }
    firingSubmissionEvents.add(form)
    try {
      if (!fireSubmissionEvents(R, form, submitter)) {
        return
      }
    } finally {
      firingSubmissionEvents.delete(form)
    }
  }
  submitWithoutEvents(R, form, submitter)
}

const firingSubmissionEvents = new Set<number>()

function fireSubmissionEvents(R: Realm, form: number, submitter: number): boolean {
  for (const id of submittableElements(form)) {
    setUserValidity(id, true)
  }
  const novalidate =
    getAttributeValue(form, 'novalidate') !== null ||
    (submitter !== form && getAttributeValue(submitter, 'formnovalidate') !== null)
  if (!novalidate) {
    const invalid = submittableElements(form).filter((id) => !checkValidity(R, id))
    if (invalid.length > 0) {
      return false
    }
  }
  const event = createEvent(
    R,
    IFACE.SubmitEvent,
    'submit',
    { bubbles: true, cancelable: true, composed: false, submitter: submitter === form ? null : wrap(submitter) },
    undefined,
    true,
  )
  return dispatch(R, Platform.unwrap(event)!, wrap(form)!)
}

function submitWithoutEvents(R: Realm, form: number, submitter: number): void {
  const override = submitter !== form ? getAttributeValue(submitter, 'formmethod') : null
  if (formMethod(override ?? getAttributeValue(form, 'method')) === 'dialog') {
    let dialog = parentOf(form)
    while (dialog !== 0 && !isHTML(dialog, 'dialog')) {
      dialog = parentOf(dialog)
    }
    if (dialog !== 0) {
      const result =
        submitter === form
          ? null
          : isHTML(submitter, 'input') && inputType(submitter) === 'image'
            ? (selectedCoordinates.get(submitter) ?? [0, 0]).join(',')
            : getAttributeValue(submitter, 'value')
      closeDialog(R, dialog, result, 0)
    }
    return
  }
  const document = ownerDocumentOf(form)
  const encoding = formEncoding(form, document)
  const entries = constructEntryList(R, form, submitter, encoding)
  if (entries === null || (read(form, KIND) & CONNECTED) === 0) {
    return
  }
  const attribute = (name: string): string | null =>
    (submitter !== form ? getAttributeValue(submitter, `form${name}`) : null) ?? getAttributeValue(form, name)
  const action = attribute('action') ?? ''
  const url = action === '' ? new URL(documentState(document).url) : parseURL(document, action)
  if (url === null) {
    return
  }
  const target = attribute('target') ?? baseTarget(document)
  const post = formMethod(attribute('method')) === 'post'
  if (url.protocol === 'javascript:') {
    planNavigation(R, form, target, url.href, undefined)
    return
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'data:') {
    R.notImplemented?.(`HTMLFormElement form submission to ${url.protocol} URLs`)
    return
  }
  if (!post || url.protocol === 'data:') {
    if (!post) {
      const fragment = url.hash
      url.hash = ''
      url.href = `${url.href.replace(/\?.*$/, '')}?${urlencoded(entries, encoding)}${fragment}`
    }
    planNavigation(R, form, target, url.href, undefined)
    return
  }
  const enctype = formEnctype(attribute('enctype'))
  if (enctype === 'multipart/form-data') {
    const token = {}
    plannedNavigations.set(form, token)
    void multipart(entries, encoding).then(({ body, boundary }) => {
      if (plannedNavigations.get(form) === token) {
        planNavigation(R, form, target, url.href, { body, contentType: `multipart/form-data; boundary=${boundary}` })
      }
    })
    return
  }
  const body =
    enctype === 'text/plain' ? textPlain(entries, encoding) : new TextEncoder().encode(urlencoded(entries, encoding))
  planNavigation(R, form, target, url.href, { body, contentType: enctype })
}

const plannedNavigations = new Map<number, object>()

function planNavigation(R: Realm, form: number, target: string, url: string, request: FormRequest | undefined): void {
  const token = {}
  plannedNavigations.set(form, token)
  hooks.planFormNavigation(ownerDocumentOf(form), target)
  queueTask(
    R,
    () => {
      if (plannedNavigations.get(form) !== token) {
        return
      }
      plannedNavigations.delete(form)
      hooks.navigateForm(ownerDocumentOf(form), target, url, request, elementNoopener(form, target))
    },
    0,
  )
}

function formEncoding(form: number, document: number): string {
  for (const label of (getAttributeValue(form, 'accept-charset') ?? '').split(/[\t\n\f\r ]+/)) {
    const encoding = label === '' ? '' : outputEncoding(label)
    if (encoding !== '') {
      return encoding
    }
  }
  return outputEncoding(documentState(document).encoding) || 'UTF-8'
}

function baseTarget(document: number): string {
  for (let id = document; id !== 0; id = following(id, document)) {
    if (isHTML(id, 'base')) {
      const target = getAttributeValue(id, 'target')
      if (target !== null) {
        return target
      }
    }
  }
  return ''
}

export function resetForm(R: Realm, form: number): void {
  if (!fire(R, wrap(form)!, 'reset', { bubbles: true, cancelable: true })) {
    return
  }
  for (const id of submittableElements(form)) {
    if (isHTML(id, ...RESETTABLE)) {
      resetControl(R, id)
    } else if (isFormAssociatedCustomElement(id)) {
      enqueueFormReset(id)
    }
  }
}

const pastNames = new Map<number, Map<string, number>>()

function pastNamesOf(form: number): Map<string, number> {
  let names = pastNames.get(form)
  if (names === undefined) {
    names = new Map()
    pastNames.set(form, names)
  }
  for (const [name, element] of names) {
    if (formOwner(element) !== form) {
      names.delete(name)
    }
  }
  return names
}

export function forgetPastNames(ids: Iterable<number>): void {
  if (pastNames.size !== 0) {
    for (const id of ids) {
      pastNames.delete(id)
    }
  }
}

const HTMLFormElement = {
  get_elements(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl)
    return (extra.elements ??= formElements(R, idOfSelf(self))) as object
  },
  get_length: (R: Realm, self: Platform) =>
    collectionIds(StateImpl.state(Platform.unwrap(HTMLFormElement.get_elements(R, self))! as HTMLCollectionImpl))
      .length,
  indexedGetter(R: Realm, self: Platform, index: number): object | null {
    const ids = collectionIds(
      StateImpl.state(Platform.unwrap(HTMLFormElement.get_elements(R, self))! as HTMLCollectionImpl),
    )
    return index < ids.length ? wrap(ids[index]) : null
  },
  namedGetter(R: Realm, self: Platform, name: string): object | null {
    const form = idOfSelf(self)
    const found = HTMLFormControlsCollection.namedItem(R, Platform.unwrap(HTMLFormElement.get_elements(R, self))!, name)
    const past = pastNamesOf(form)
    if (found === null) {
      const element = past.get(name) ?? 0
      return element !== 0 ? wrap(element) : null
    }
    const element = nodeId(found)
    if (element !== 0) {
      past.set(name, element)
    }
    return found
  },
  supportedPropertyNames(R: Realm, self: Platform): string[] {
    const names: string[] = [...pastNamesOf(idOfSelf(self)).keys()]
    const ids = collectionIds(
      StateImpl.state(Platform.unwrap(HTMLFormElement.get_elements(R, self))! as HTMLCollectionImpl),
    )
    for (const id of ids) {
      for (const name of [getAttributeValue(id, 'id'), getAttributeValue(id, 'name')]) {
        if (name !== null && name !== '' && !names.includes(name)) {
          names.push(name)
        }
      }
    }
    return names
  },
  submit: (R: Realm, self: Platform) => submitForm(R, idOfSelf(self), idOfSelf(self), true),
  requestSubmit(R: Realm, self: Platform, submitter: object | null): void {
    const form = idOfSelf(self)
    let submitterId = form
    if (submitter !== null) {
      submitterId = nodeId(submitter)
      if (!isSubmitButton(submitterId)) {
        throw typeError(R, 'The submitter is not a submit button.')
      }
      if (formOwner(submitterId) !== form) {
        throw domException(R, 'NotFoundError', 'The submitter is not owned by this form.')
      }
    }
    submitForm(R, form, submitterId, false)
  },
  reset: (R: Realm, self: Platform) => resetForm(R, idOfSelf(self)),
  checkValidity(R: Realm, self: Platform): boolean {
    return submittableElements(idOfSelf(self))
      .map((id) => checkValidity(R, id))
      .every(Boolean)
  },
  reportValidity(R: Realm, self: Platform): boolean {
    return HTMLFormElement.checkValidity(R, self)
  },
  get_method: (_: Realm, self: Platform) => formMethod(getAttributeValue(idOfSelf(self), 'method')),
  set_method: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'method', value),
  get_enctype: (_: Realm, self: Platform) => formEnctype(getAttributeValue(idOfSelf(self), 'enctype')),
  set_enctype: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'enctype', value),
  get_encoding: (_: Realm, self: Platform) => formEnctype(getAttributeValue(idOfSelf(self), 'enctype')),
  set_encoding: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'enctype', value),
  get_autocomplete(_: Realm, self: Platform): string {
    return asciiLowercase(getAttributeValue(idOfSelf(self), 'autocomplete') ?? '') === 'off' ? 'off' : 'on'
  },
  set_autocomplete: (R: Realm, self: Platform, value: string) =>
    setAttributeValue(R, idOfSelf(self), 'autocomplete', value),
  get_action: (_: Realm, self: Platform) => actionURL(idOfSelf(self), 'action'),
}

const HTMLLabelElement = {
  get_control: (_: Realm, self: Platform) => wrap(retarget(labeledControl(idOfSelf(self)), idOfSelf(self))),
  get_form(_: Realm, self: Platform): object | null {
    const control = labeledControl(idOfSelf(self))
    return control === 0 ? null : wrap(retarget(formOwner(control), idOfSelf(self)))
  },
}

const HTMLFieldSetElement = {
  ...validation,
  get_type: () => 'fieldset',
  get_elements(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl)
    const fieldset = idOfSelf(self)
    return (extra.elements ??= createCollection(R, fieldset, (id) => isListed(id), {
      attributeSensitive: true,
    })) as object
  },
}

const HTMLOutputElement = {
  ...validation,
  get_type: () => 'output',
  get_defaultValue(_: Realm, self: Platform): string {
    const id = idOfSelf(self)
    const state = peekState(id)
    return state !== undefined && state.dirtyValue ? state.value : (binding.textContent(id) ?? '')
  },
  set_defaultValue(R: Realm, self: Platform, value: string): void {
    const id = idOfSelf(self)
    const state = peekState(id)
    if (state !== undefined && state.dirtyValue) {
      state.value = value
      return
    }
    mutations.replaceAllWithText(R, id, value)
  },
  get_value: (_: Realm, self: Platform) => binding.textContent(idOfSelf(self)) ?? '',
  set_value(R: Realm, self: Platform, value: string): void {
    const id = idOfSelf(self)
    const state = controlState(id)
    if (!state.dirtyValue) {
      state.value = binding.textContent(id) ?? ''
      state.dirtyValue = true
    }
    mutations.replaceAllWithText(R, id, value)
  },
}

const numberAttribute = (id: number, name: string): number | null => {
  const value = getAttributeValue(id, name)
  return value === null ? null : parseFloatingPoint(value)
}

function meterValues(id: number): Record<'min' | 'max' | 'value' | 'low' | 'high' | 'optimum', number> {
  const min = numberAttribute(id, 'min') ?? 0
  const max = Math.max(numberAttribute(id, 'max') ?? 1, min)
  const clamp = (value: number): number => Math.min(Math.max(value, min), max)
  const low = clamp(numberAttribute(id, 'low') ?? min)
  return {
    min,
    max,
    value: clamp(numberAttribute(id, 'value') ?? 0),
    low,
    high: Math.max(clamp(numberAttribute(id, 'high') ?? max), low),
    optimum: clamp(numberAttribute(id, 'optimum') ?? (min + max) / 2),
  }
}

const meterGetter = (key: keyof ReturnType<typeof meterValues>) => (_: Realm, self: Platform) =>
  meterValues(idOfSelf(self))[key]

const HTMLMeterElement = {
  get_value: meterGetter('value'),
  get_min: meterGetter('min'),
  get_max: meterGetter('max'),
  get_low: meterGetter('low'),
  get_high: meterGetter('high'),
  get_optimum: meterGetter('optimum'),
  get_labels: validation.get_labels,
}

const progressMax = (id: number): number => {
  const max = numberAttribute(id, 'max')
  return max !== null && max > 0 ? max : 1
}

const progressValue = (id: number): number => {
  const value = numberAttribute(id, 'value')
  return Math.min(value !== null && value > 0 ? value : 0, progressMax(id))
}

const HTMLProgressElement = {
  get_value: (_: Realm, self: Platform) => progressValue(idOfSelf(self)),
  get_position(_: Realm, self: Platform): number {
    const id = idOfSelf(self)
    return getAttributeValue(id, 'value') === null ? -1 : progressValue(id) / progressMax(id)
  },
  get_labels: validation.get_labels,
}

const HTMLObjectElement = { ...validation }

const HTMLDataListElement = {
  get_options(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl)
    return (extra.options ??= createCollection(R, idOfSelf(self), (id) => isHTML(id, 'option'))) as object
  },
}

const HTMLLegendElement = {
  get_form(_: Realm, self: Platform): object | null {
    const parent = parentOf(idOfSelf(self))
    return parent !== 0 && isHTML(parent, 'fieldset') ? wrap(retarget(formOwner(parent), parent)) : null
  },
}

const HTMLFormControlsCollection = {
  namedItem(R: Realm, self: Platform, name: string): object | null {
    if (name === '') {
      return null
    }
    const state = collectionState(self)
    const matches = (): number[] => collectionIds(state).filter((id) => namedMatch(id, name))
    const found = matches()
    if (found.length === 0) {
      return null
    }
    return found.length === 1 ? wrap(found[0]) : liveNodeList(R, IFACE.RadioNodeList, matches)
  },
  supportedPropertyNames: HTMLCollection.supportedPropertyNames,
}

const radiosOf = (self: Platform): number[] =>
  nodeListIds(self).filter((id) => isHTML(id, 'input') && inputType(id) === 'radio')

const RadioNodeList = {
  get_value(_: Realm, self: Platform): string {
    const checked = radiosOf(self).find(isChecked)
    return checked === undefined ? '' : (getAttributeValue(checked, 'value') ?? 'on')
  },
  set_value(_: Realm, self: Platform, value: string): void {
    const element = radiosOf(self).find((id) => {
      const own = getAttributeValue(id, 'value')
      return value === 'on' ? own === null || own === value : own === value
    })
    if (element !== undefined) {
      setChecked(element, true, true)
    }
  },
}

const BLOCKS_IMPLICIT_SUBMISSION = new Set([
  'text',
  'search',
  'tel',
  'url',
  'email',
  'password',
  'date',
  'month',
  'week',
  'time',
  'datetime-local',
  'number',
])

export function implicitSubmission(R: Realm, id: number): boolean {
  const form = isHTML(id, 'input') && BLOCKS_IMPLICIT_SUBMISSION.has(inputType(id)) ? formOwner(id) : 0
  if (form === 0) {
    return false
  }
  const button = submittableElements(form).find(isSubmitButton)
  if (button !== undefined) {
    if (!isDisabled(button)) {
      hooks.click(R, button)
    }
    return true
  }
  const blocking = submittableElements(form).filter(
    (field) => isHTML(field, 'input') && BLOCKS_IMPLICIT_SUBMISSION.has(inputType(field)),
  )
  if (blocking.length <= 1) {
    submitForm(R, form, form, false)
  }
  return true
}

export const isSubmitButton = (id: number): boolean =>
  (isHTML(id, 'button') && buttonType(id) === 'submit') ||
  (isHTML(id, 'input') && ['submit', 'image'].includes(inputType(id)))

type Entry = [string, string | object]

class FormDataImpl extends StateImpl<{ entries: Entry[] }> {
  #formData = true

  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && #formData in value && value.#formData
  }
}

const submissionValues = new Map<number, Entry[] | string | object | null>()

export function setSubmissionValue(id: number, value: string | object | null): void {
  const target = typeof value === 'object' && value !== null ? Platform.unwrap(value) : null
  submissionValues.set(
    id,
    target instanceof FormDataImpl
      ? StateImpl.state(target).entries.map((entry): Entry => [entry[0], entry[1]])
      : value,
  )
}

export function forgetSubmissionValues(ids: Uint32Array): void {
  if (submissionValues.size !== 0 || selectedCoordinates.size !== 0) {
    for (const id of ids) {
      submissionValues.delete(id)
      selectedCoordinates.delete(id)
    }
  }
}

const entriesOf = (self: Platform): Entry[] => StateImpl.state(self as FormDataImpl).entries

export const formDataEntries = (value: Platform): Entry[] | null =>
  Platform.iface(value) === IFACE.FormData ? entriesOf(value) : null

const constructing = new Set<number>()

function entryValue(R: Realm, value: string | object, filename: string | undefined): string | object {
  if (typeof value === 'string') {
    return value
  }
  const iface = Platform.iface(Platform.unwrap(value)!)
  if (iface === IFACE.File && filename === undefined) {
    return value
  }
  const blob = hostBlobOf(value)
  const name = filename ?? (iface === IFACE.File ? (blob as HostFile).name : 'blob')
  return createBlob(R, new HostFile([blob], name, { type: blob.type }), name)
}

function wrappedTextareaValue(id: number): string {
  const value = textareaValue(id)
  if (asciiLowercase(getAttributeValue(id, 'wrap') ?? '') !== 'hard') {
    return value
  }
  const width = parseNonNegativeInteger(getAttributeValue(id, 'cols') ?? '') || 20
  return value
    .split('\n')
    .map((line) => {
      const wrapped: string[] = []
      while (line.length > width) {
        const space = line.lastIndexOf(' ', width)
        wrapped.push(line.slice(0, space > 0 ? space : width))
        line = line.slice(space > 0 ? space + 1 : width)
      }
      return [...wrapped, line].join('\n')
    })
    .join('\n')
}

const DIRNAME_TYPES = new Set([
  'hidden',
  'text',
  'search',
  'tel',
  'url',
  'email',
  'password',
  'submit',
  'reset',
  'button',
])

function constructEntryList(R: Realm, form: number, submitter: number, encoding = 'UTF-8'): Entry[] | null {
  if (constructing.has(form)) {
    return null
  }
  constructing.add(form)
  const entries: Entry[] = []
  for (const field of submittableElements(form)) {
    if (isFormAssociatedCustomElement(field)) {
      const value = submissionValues.get(field)
      const name = getAttributeValue(field, 'name') ?? ''
      if (isDisabled(field) || value === undefined || value === null) {
        continue
      }
      if (Array.isArray(value)) {
        entries.push(...value.map((entry): Entry => [entry[0], entry[1]]))
      } else if (name !== '') {
        entries.push([name, value])
      }
      continue
    }
    if (!isHTML(field, 'button', 'input', 'select', 'textarea') || isDisabled(field)) {
      continue
    }
    let inDatalist = false
    for (let ancestor = parentOf(field); ancestor !== 0; ancestor = parentOf(ancestor)) {
      inDatalist ||= isHTML(ancestor, 'datalist')
    }
    const type = isHTML(field, 'input') ? inputType(field) : ''
    const isButton = isHTML(field, 'button') || ['submit', 'reset', 'button', 'image'].includes(type)
    if (
      inDatalist ||
      (isButton && field !== submitter) ||
      ((type === 'checkbox' || type === 'radio') && !isChecked(field))
    ) {
      continue
    }
    const name = getAttributeValue(field, 'name') ?? ''
    if (type === 'image') {
      const prefix = name === '' ? '' : `${name}.`
      const [x, y] = selectedCoordinates.get(field) ?? [0, 0]
      entries.push([`${prefix}x`, String(x)], [`${prefix}y`, String(y)])
      continue
    }
    if (name === '') {
      continue
    }
    if (isHTML(field, 'select')) {
      for (const option of optionsOf(field)) {
        if (isOptionSelected(option) && !isDisabled(option)) {
          entries.push([name, optionValue(option)])
        }
      }
    } else if (type === 'checkbox' || type === 'radio') {
      entries.push([name, getAttributeValue(field, 'value') ?? 'on'])
    } else if (type === 'file') {
      const files = peekState(field)?.files as { length: number; [index: number]: object } | null | undefined
      if (files === null || files === undefined || files.length === 0) {
        entries.push([name, createBlob(R, new HostFile([], '', { type: 'application/octet-stream' }), '')])
      } else {
        for (let index = 0; index < files.length; index++) {
          entries.push([name, files[index]])
        }
      }
    } else if (type === 'hidden' && asciiLowercase(name) === '_charset_') {
      entries.push([name, encoding])
    } else if (isHTML(field, 'textarea')) {
      entries.push([name, wrappedTextareaValue(field)])
    } else if (isHTML(field, 'button')) {
      entries.push([name, getAttributeValue(field, 'value') ?? ''])
    } else {
      entries.push([name, inputValue(field)])
    }
    const dirname = getAttributeValue(field, 'dirname')
    if (dirname !== null && dirname !== '' && (isHTML(field, 'textarea') || DIRNAME_TYPES.has(type))) {
      entries.push([dirname, binding.matches(field, ':dir(rtl)') === 1 ? 'rtl' : 'ltr'])
    }
  }
  for (const entry of entries) {
    entry[0] = entry[0].toWellFormed()
    if (typeof entry[1] === 'string') {
      entry[1] = entry[1].toWellFormed()
    }
  }
  const formData = create(R, IFACE.FormData, FormDataImpl, [{ entries }])
  const event = createEvent(R, IFACE.FormDataEvent, 'formdata', { bubbles: true, formData }, undefined, true)
  dispatch(R, Platform.unwrap(event)!, wrap(form)!)
  constructing.delete(form)
  return entries
}

const FormData = {
  construct(R: Realm, newTarget: Function, form: object | undefined, submitter: object | null): object {
    let entries: Entry[] = []
    if (form !== undefined) {
      const formId = nodeId(form)
      const submitterId = submitter === null ? 0 : nodeId(submitter)
      if (submitterId !== 0) {
        if (!isSubmitButton(submitterId)) {
          throw typeError(R, 'The submitter is not a submit button.')
        }
        if (formOwner(submitterId) !== formId) {
          throw domException(R, 'NotFoundError', 'The submitter does not belong to the form.')
        }
      }
      const list = constructEntryList(R, formId, submitterId)
      if (list === null) {
        throw domException(R, 'InvalidStateError', 'The form is already constructing an entry list.')
      }
      entries = list
    }
    return create(R, IFACE.FormData, FormDataImpl, [{ entries }], newTarget)
  },
  append(R: Realm, self: Platform, name: string, value: string | object, filename?: string): void {
    entriesOf(self).push([name, entryValue(R, value, filename)])
  },
  delete(_: Realm, self: Platform, name: string): void {
    const entries = entriesOf(self)
    for (let index = entries.length - 1; index >= 0; index--) {
      if (entries[index][0] === name) {
        entries.splice(index, 1)
      }
    }
  },
  get: (_: Realm, self: Platform, name: string) => entriesOf(self).find(([key]) => key === name)?.[1] ?? null,
  getAll: (_: Realm, self: Platform, name: string) =>
    entriesOf(self)
      .filter(([key]) => key === name)
      .map(([, value]) => value),
  has: (_: Realm, self: Platform, name: string) => entriesOf(self).some(([key]) => key === name),
  set(R: Realm, self: Platform, name: string, value: string | object, filename?: string): void {
    const entries = entriesOf(self)
    const entry: Entry = [name, entryValue(R, value, filename)]
    const first = entries.findIndex(([key]) => key === name)
    if (first === -1) {
      entries.push(entry)
      return
    }
    entries[first] = entry
    for (let index = entries.length - 1; index > first; index--) {
      if (entries[index][0] === name) {
        entries.splice(index, 1)
      }
    }
  },
  pairs: (_: Realm, self: Platform) => entriesOf(self),
}

const STATE = {
  enabled: 8,
  disabled: 16,
  checked: 32,
  indeterminate: 64,
  placeholderShown: 128,
  valid: 1024,
  invalid: 2048,
  userValid: 4096,
  userInvalid: 8192,
  required: 32768,
  optional: 65536,
  inRange: 2097152,
  outOfRange: 4194304,
  readOnly: 8388608,
  readWrite: 16777216,
  default: 33554432,
}

const TEXT_ENTRY = new Set([
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
  'date',
  'month',
  'week',
  'time',
  'datetime-local',
])
const REQUIRABLE = new Set([...TEXT_ENTRY, 'checkbox', 'radio', 'file'])

function candidatesValidity(id: number, scope: (candidate: number) => boolean): number {
  for (const candidate of descendantsOf(id)) {
    if (scope(candidate) && isCandidateForValidation(candidate) && !isValid(validityOf(candidate))) {
      return STATE.invalid
    }
  }
  return STATE.valid
}

function descendantsOf(root: number): number[] {
  const result: number[] = []
  for (let node = following(root, root); node !== 0; node = following(node, root)) {
    result.push(node)
  }
  return result
}

export function stateBits(id: number): number {
  let bits = 0
  if (
    isHTML(id, 'input', 'select', 'textarea', 'button', 'fieldset', 'optgroup', 'option') ||
    isFormAssociatedCustomElement(id)
  ) {
    const select = isHTML(id, 'option') ? selectOf(id) : isHTML(id, 'optgroup') ? selectOf(id, 1) : 0
    bits += isDisabled(id) || (select !== 0 && isDisabled(select)) ? STATE.disabled : STATE.enabled
  }
  let mutable = false
  if (isHTML(id, 'input')) {
    const type = inputType(id)
    if ((type === 'checkbox' || type === 'radio') && isChecked(id)) {
      bits += STATE.checked
    }
    if (type === 'checkbox' && peekState(id)?.indeterminate === true && getAttributeValue(id, 'switch') === null) {
      bits += STATE.indeterminate
    }
    if (type === 'radio' && !isChecked(id) && !radioGroup(id).some(isChecked)) {
      bits += STATE.indeterminate
    }
    if ((type === 'checkbox' || type === 'radio') && getAttributeValue(id, 'checked') !== null) {
      bits += STATE.default
    }
    if (REQUIRABLE.has(type)) {
      bits += getAttributeValue(id, 'required') !== null ? STATE.required : STATE.optional
    }
    if (TEXT_ENTRY.has(type) || type === 'textarea') {
      mutable = getAttributeValue(id, 'readonly') === null && !isDisabled(id)
      if (getAttributeValue(id, 'placeholder') !== null && inputValue(id) === '') {
        bits += STATE.placeholderShown
      }
    }
    const input = NUMERIC_INPUTS[type]
    if (
      input !== undefined &&
      isCandidateForValidation(id) &&
      inputLimits(id, type, input).some((limit) => limit !== null)
    ) {
      const validity = validityOf(id)
      bits += validity.rangeUnderflow || validity.rangeOverflow ? STATE.outOfRange : STATE.inRange
    }
    if (type === 'submit' || type === 'image') {
      const form = formOwner(id)
      if (form !== 0 && submittableElements(form).find(isSubmitButton) === id) {
        bits += STATE.default
      }
    }
  } else if (isHTML(id, 'textarea')) {
    bits += getAttributeValue(id, 'required') !== null ? STATE.required : STATE.optional
    mutable = getAttributeValue(id, 'readonly') === null && !isDisabled(id)
    if (getAttributeValue(id, 'placeholder') !== null && textareaValue(id) === '') {
      bits += STATE.placeholderShown
    }
  } else if (isHTML(id, 'select')) {
    bits += getAttributeValue(id, 'required') !== null ? STATE.required : STATE.optional
  } else if (isHTML(id, 'progress')) {
    if (getAttributeValue(id, 'value') === null) {
      bits += STATE.indeterminate
    }
  } else if (isHTML(id, 'option')) {
    if (isOptionSelected(id)) {
      bits += STATE.checked
    }
    if (getAttributeValue(id, 'selected') !== null) {
      bits += STATE.default
    }
  } else if (isHTML(id, 'button')) {
    const form = formOwner(id)
    if (buttonType(id) === 'submit' && form !== 0 && submittableElements(form).find(isSubmitButton) === id) {
      bits += STATE.default
    }
  }
  bits += mutable ? STATE.readWrite : STATE.readOnly
  if (isCandidateForValidation(id)) {
    const valid = isValid(validityOf(id))
    bits += valid ? STATE.valid : STATE.invalid
    if (peekState(id)?.userValidity === true) {
      bits += valid ? STATE.userValid : STATE.userInvalid
    }
  } else if (isHTML(id, 'form')) {
    bits += candidatesValidity(id, (candidate) => formOwner(candidate) === id)
  } else if (isHTML(id, 'fieldset')) {
    bits += candidatesValidity(id, () => true)
  }
  return bits
}

export const formImplementations = {
  HTMLInputElement,
  HTMLTextAreaElement,
  HTMLSelectElement,
  HTMLOptionsCollection,
  HTMLOptionElement,
  HTMLButtonElement,
  HTMLFormElement,
  HTMLFormControlsCollection,
  RadioNodeList,
  FormData,
  HTMLLabelElement,
  HTMLFieldSetElement,
  HTMLOutputElement,
  HTMLMeterElement,
  HTMLProgressElement,
  HTMLObjectElement,
  HTMLDataListElement,
  HTMLLegendElement,
  ValidityState,
}

export function hasActivationBehavior(id: number): boolean {
  if (isHTML(id, 'input')) {
    return true
  }
  if (isHTML(id, 'button')) {
    return !isDisabled(id)
  }
  if (isHTML(id, 'label')) {
    return labeledControl(id) !== 0
  }
  if (isHTML(id, 'summary')) {
    return true
  }
  return isHTML(id, 'a', 'area') && getAttributeValue(id, 'href') !== null
}

export function legacyPreActivation(_R: Realm, id: number): unknown {
  if (!isHTML(id, 'input')) {
    return undefined
  }
  const type = inputType(id)
  if (type === 'checkbox') {
    initializeChecked(id)
    const state = controlState(id)
    const old = { checked: state.checked, indeterminate: state.indeterminate }
    state.indeterminate = false
    setChecked(id, !state.checked, true)
    return old
  }
  if (type === 'radio') {
    initializeChecked(id)
    const previouslyChecked = [id, ...radioGroup(id)].find(isChecked) ?? 0
    const old = { checked: isChecked(id), previous: previouslyChecked }
    if (old.checked) {
      unchangedRadios.add(id)
    }
    setChecked(id, true, true)
    return old
  }
  return undefined
}

export function legacyCanceledActivation(_R: Realm, id: number, saved: unknown): void {
  if (saved === undefined || !isHTML(id, 'input')) {
    return
  }
  const type = inputType(id)
  const state = controlState(id)
  unchangedRadios.delete(id)
  if (type === 'checkbox') {
    const old = saved as { checked: boolean; indeterminate: boolean }
    state.checked = old.checked
    state.indeterminate = old.indeterminate
  } else if (type === 'radio') {
    const old = saved as { checked: boolean; previous: number }
    if (old.previous !== 0 && radioGroup(id).includes(old.previous)) {
      setChecked(old.previous, true, true)
    } else {
      state.checked = old.checked
    }
  }
}

function isInteractive(id: number): boolean {
  if (kindOf(id) !== ELEMENT_NODE || namespaceOf(id) !== NS_HTML) {
    return false
  }
  switch (elementLocalName(id)) {
    case 'a':
      return getAttributeValue(id, 'href') !== null
    case 'audio':
    case 'video':
      return getAttributeValue(id, 'controls') !== null
    case 'img':
      return getAttributeValue(id, 'usemap') !== null
    case 'input':
      return inputType(id) !== 'hidden'
    case 'button':
    case 'details':
    case 'embed':
    case 'iframe':
    case 'label':
    case 'select':
    case 'textarea':
      return true
    default:
      return false
  }
}

const unchangedRadios = new Set<number>()

const PICKER_TYPES = new Set(['color', 'date', 'datetime-local', 'file', 'month', 'time', 'week'])

function showPickerIfApplicable(id: number): boolean {
  const global = realmOfNode(id)
  if (!hasTransientActivation(global) || !isMutable(id)) {
    return false
  }
  consumeUserActivation(global)
  return true
}

function skippedOrNotRendered(id: number): boolean {
  if (!isBeingRendered(id)) {
    return true
  }
  for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (kindOf(ancestor) === ELEMENT_NODE && binding.computedValue(ancestor, 'content-visibility') === 'hidden') {
      return true
    }
  }
  return false
}

function showPicker(R: Realm, id: number): void {
  if (!isMutable(id)) {
    throw domException(R, 'InvalidStateError', 'The element is not mutable.')
  }
  const global = realmOfNode(id)
  if (!sameOriginWithTop(global) && (isHTML(id, 'select') || !['file', 'color'].includes(inputType(id)))) {
    throw domException(R, 'SecurityError', 'showPicker() is not allowed in a cross-origin iframe.')
  }
  if (!hasTransientActivation(global)) {
    throw domException(R, 'NotAllowedError', 'showPicker() requires a user gesture.')
  }
  if (isHTML(id, 'select') && skippedOrNotRendered(id)) {
    throw domException(R, 'NotSupportedError', 'The select element is not being rendered.')
  }
  if (showPickerIfApplicable(id) && isHTML(id, 'select')) {
    showSelectPicker(R, id)
  }
}

const selectedCoordinates = new Map<number, [number, number]>()

export function activationBehavior(R: Realm, id: number, event: Platform): boolean {
  const connected = (read(id, KIND) & CONNECTED) !== 0
  if (isHTML(id, 'input')) {
    const type = inputType(id)
    if (isDisabled(id) && type !== 'checkbox' && type !== 'radio') {
      return false
    }
    if (PICKER_TYPES.has(type)) {
      return showPickerIfApplicable(id)
    }
    if (type === 'checkbox' || type === 'radio') {
      const unchanged = unchangedRadios.delete(id)
      if (connected && !unchanged) {
        fire(R, wrap(id)!, 'input', { bubbles: true, composed: true })
        fire(R, wrap(id)!, 'change', { bubbles: true })
      }
      if (eventState(event).trusted) {
        setUserValidity(id, true)
      }
      return true
    }
    const form = connected ? formOwner(id) : 0
    if (form !== 0 && (type === 'submit' || type === 'image')) {
      const init = event === null ? undefined : eventState(event).init
      const origin = type === 'image' && typeof init?.clientX === 'number' ? hooks.paddingOrigin(id) : null
      if (origin !== null) {
        selectedCoordinates.set(id, [
          Math.trunc(init!.clientX as number) - Math.trunc(origin[0]),
          Math.trunc((init!.clientY as number) ?? 0) - Math.trunc(origin[1]),
        ])
      }
      submitForm(R, form, id, false)
      return true
    }
    if (form !== 0 && type === 'reset') {
      resetForm(R, form)
      return true
    }
    return false
  }
  if (isHTML(id, 'button')) {
    const form = connected && !isDisabled(id) ? formOwner(id) : 0
    const type = form === 0 ? '' : buttonType(id)
    if (type === 'submit') {
      submitForm(R, form, id, false)
    } else if (type === 'reset') {
      resetForm(R, form)
    }
    return type === 'submit' || type === 'reset'
  }
  if (isHTML(id, 'label', 'summary')) {
    const target = event === null ? 0 : nodeId(Reflect.get(Platform.unwrap(event)!, 'target') ?? {})
    for (let node = target; node !== 0 && node !== id; node = parentOf(node)) {
      if (isInteractive(node)) {
        return isHTML(id, 'label')
      }
    }
  }
  if (isHTML(id, 'label')) {
    const control = labeledControl(id)
    return control !== 0 && !isDisabled(control) && clickControl(R, control, event)
  }
  if (isHTML(id, 'summary')) {
    const details = parentOf(id)
    if (details === 0 || !isHTML(details, 'details') || firstSummary(details) !== id) {
      return false
    }
    if (getAttributeValue(details, 'open') === null) {
      setAttributeValue(R, details, 'open', '')
    } else {
      removeAttributeValue(R, details, 'open')
    }
    return true
  }
  if (isHTML(id, 'a', 'area') && !isEditingHost(id)) {
    followHyperlink(R, id)
    return true
  }
  return false
}

let clickControl: (R: Realm, control: number, event: Platform) => boolean = () => false

export const setLabelClick = (handler: (R: Realm, control: number, event: Platform) => boolean): void => {
  clickControl = handler
}

function elementNoopener(id: number, target: string): boolean {
  const rel = asciiLowercase(getAttributeValue(id, 'rel') ?? '').split(/[\t\n\f\r ]+/)
  return (
    rel.includes('noopener') ||
    rel.includes('noreferrer') ||
    (!rel.includes('opener') && asciiLowercase(target) === '_blank')
  )
}

function followHyperlink(R: Realm, id: number): void {
  const href = getAttributeValue(id, 'href')
  const document = ownerDocumentOf(id)
  if (href === null || R.window === undefined || (isHTML(id, 'area') && (read(id, KIND) & CONNECTED) === 0)) {
    return
  }
  const url = parseURL(document, href)
  if (url !== null && getAttributeValue(id, 'download') !== null) {
    hooks.downloadHyperlink(document, url.href)
  } else if (url !== null) {
    const target = getAttributeValue(id, 'target') ?? baseTarget(document)
    hooks.followHyperlink(document, target, url.href, elementNoopener(id, target))
    sendPings(R, id, document, url.href)
  }
}

const REFERRER_POLICIES = new Set([
  'no-referrer',
  'no-referrer-when-downgrade',
  'same-origin',
  'origin',
  'strict-origin',
  'origin-when-cross-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
])

const LEGACY_REFERRER_POLICIES: Record<string, string> = {
  never: 'no-referrer',
  default: 'strict-origin-when-cross-origin',
  always: 'unsafe-url',
  'origin-when-crossorigin': 'origin-when-cross-origin',
}

function documentReferrerPolicy(document: number): string {
  let policy = ''
  for (const meta of Array.from(binding.querySelectorAll(document, 'meta[name][content]') ?? [])) {
    const content = asciiLowercase(getAttributeValue(meta, 'content')!)
    const value = LEGACY_REFERRER_POLICIES[content] ?? content
    if (asciiLowercase(getAttributeValue(meta, 'name')!) === 'referrer' && REFERRER_POLICIES.has(value)) {
      policy = value
    }
  }
  return policy
}

function sendPings(R: Realm, id: number, document: number, target: string): void {
  const ping = getAttributeValue(id, 'ping')
  if (ping === null) {
    return
  }
  const from = new URL(documentState(document).url)
  const origin = new URL(originOf(document)).origin
  const policy = documentReferrerPolicy(document)
  for (const token of ping.split(/[\t\n\f\r ]+/)) {
    const url = token === '' ? null : parseURL(document, token)
    if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      continue
    }
    const headers: Record<string, string> = { 'content-type': 'text/ping', 'ping-to': target }
    if (url.origin === from.origin) {
      headers['ping-from'] = from.href
    } else if (from.protocol !== 'https:') {
      headers.referer = from.href
      headers['ping-from'] = from.href
    }
    const downgrade = origin.startsWith('https:') && url.protocol !== 'https:'
    headers.origin =
      policy === 'no-referrer' ||
      (downgrade &&
        ['no-referrer-when-downgrade', 'strict-origin', 'strict-origin-when-cross-origin'].includes(policy)) ||
      (policy === 'same-origin' && url.origin !== origin)
        ? 'null'
        : origin
    void (R.fetchNetwork ?? fetchFollowingRedirects)(
      url.href,
      { method: 'POST', headers, body: 'PING' },
      R.cookies,
    ).then(
      (response) => response.body?.cancel(),
      () => {},
    )
  }
}

export function cloneControlState(source: number, copy: number): void {
  const state = peekState(source)
  if (state === undefined) {
    return
  }
  const target = controlState(copy)
  target.value = state.value
  target.dirtyValue = state.dirtyValue
  target.checked = state.checked
  target.checkedSet = state.checkedSet
  target.dirtyChecked = state.dirtyChecked
  target.indeterminate = state.indeterminate
}

export const isDisabledFormControl = (id: number): boolean =>
  (isHTML(id, 'button', 'input', 'select', 'textarea') || isFormAssociatedCustomElement(id)) && isDisabled(id)

function inputTypeChanged(R: Realm, id: number): void {
  const after = inputType(id)
  const state = peekState(id)
  const before = state?.type ?? after
  if (after === 'radio' && isChecked(id)) {
    setChecked(id, true, state?.dirtyChecked ?? false)
  }
  if (state === undefined || before === after) {
    return
  }
  state.type = after
  const value =
    before === 'file' ? '' : state.dirtyValue ? state.value : sanitize(before, getAttributeValue(id, 'value') ?? '', id)
  if (valueMode(before) === 'value' && valueMode(after).startsWith('default')) {
    if (value !== '') {
      setAttributeValue(R, id, 'value', value)
    }
  } else if (valueMode(before) !== 'value' && valueMode(after) === 'value') {
    state.dirtyValue = false
  } else if (valueMode(after) === 'filename') {
    state.files = null
  }
  if (state.dirtyValue) {
    state.value = sanitize(after, state.value, id)
  }
  if (!SELECTION_TYPES.has(before) && SELECTION_TYPES.has(after)) {
    state.selectionStart = 0
    state.selectionEnd = 0
    state.selectionDirection = 'none'
  }
}

export function controlAttributeChanged(R: Realm, id: number, localName: string, value: string | null): void {
  if (localName === 'type' && isHTML(id, 'input')) {
    inputTypeChanged(R, id)
  } else if (['alpha', 'colorspace', 'multiple'].includes(localName) && isHTML(id, 'input')) {
    const state = peekState(id)
    const type = inputType(id)
    if (state !== undefined && state.dirtyValue && type === (localName === 'multiple' ? 'email' : 'color')) {
      state.value = sanitize(type, state.value, id)
    }
  } else if (localName === 'name' || localName === 'form') {
    if (isHTML(id, 'input') && inputType(id) === 'radio' && isChecked(id)) {
      setChecked(id, true, peekState(id)?.dirtyChecked ?? false)
    }
  } else if (localName === 'checked' && isHTML(id, 'input')) {
    const state = peekState(id)
    if (state === undefined || !state.dirtyChecked) {
      setChecked(id, value !== null, false)
    }
  } else if (localName === 'selected' && isHTML(id, 'option')) {
    const state = peekState(id)
    if (state === undefined || !state.dirtySelected) {
      const select = selectOf(id)
      const apply = (): void => {
        if (value !== null && select !== 0 && !isMultiple(select)) {
          for (const option of optionsOf(select)) {
            setSelected(option, option === id)
          }
        } else {
          setSelected(id, value !== null)
        }
      }
      if (select === 0) {
        apply()
      } else {
        resetSelectedness(R, select, false, apply)
      }
    }
  } else if ((localName === 'size' || localName === 'multiple') && isHTML(id, 'select')) {
    resetSelectedness(R, id, localName === 'multiple', () => {
      if (localName === 'multiple' && value === null) {
        for (const option of optionsOf(id).filter(optionSelected).slice(1)) {
          setSelected(option, false)
        }
      }
    })
  } else if (localName === 'disabled' && isHTML(id, 'option', 'optgroup')) {
    const select = isHTML(id, 'option') ? selectOf(id) : isHTML(parentOf(id), 'select') ? parentOf(id) : 0
    if (select !== 0) {
      resetSelectedness(R, select, false, () => {})
    }
  }
}

export { selectOf, optionsOf, isHTML, setSelected }
