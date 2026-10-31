import { ELEMENT_NODE, TEXT_NODE, binding } from '../native.ts'
import type { Realm } from '../realm.ts'
import { ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { getAttributeValue } from './element.ts'
import { fire } from './events.ts'
import { focus, focusedElement, isFocusable } from './focus.ts'
import {
  isDisabled,
  isHTML,
  isMultiple,
  optionText,
  optionsOf,
  rendersAsDropDown,
  selectOf,
  selectOption,
  selectedOptionOf,
  setUserValidity,
  updateSelectedContents,
} from './forms.ts'
import { hidePopover, isShowing, showPopover } from './popover.ts'
import { refreshSlots, setUserAgentSlottables, trackShadowRoot } from './shadow.ts'
import { childrenOf, firstElementChildOf, kindOf, parentOf } from './tree.ts'
import { queueTask } from './window.ts'

interface Parts {
  buttonSlot: number
  text: number
  popover: number
  popoverSlot: number
  appearance: string
}

const parts = new Map<number, Parts>()
const owners = new Map<number, number>()

export const isSelectPicker = (id: number): boolean => parts.get(owners.get(id) ?? 0)?.popover === id

export const selectPickerOf = (select: number): number => parts.get(select)?.popover ?? 0

export const isPickerOpen = (select: number): boolean => {
  const popover = parts.get(select)?.popover
  return popover !== undefined && isShowing(popover)
}

const usesBaseAppearance = (select: number): boolean => binding.computedValue(select, 'appearance') === 'base-select'

const isDropDownBase = (select: number): boolean => rendersAsDropDown(select) && usesBaseAppearance(select)

const pickerAppearance = (popover: number): string => binding.computedValue(popover, 'appearance') ?? ''

function buttonOf(select: number): number {
  const first = firstElementChildOf(select)
  return first !== 0 && isHTML(first, 'button') ? first : 0
}

export const isSelectButton = (id: number): boolean => {
  const parent = parentOf(id)
  return parent !== 0 && isHTML(parent, 'select') && buttonOf(parent) === id
}

setUserAgentSlottables((slot) => {
  const select = owners.get(slot)
  if (select === undefined) {
    return null
  }
  const button = buttonOf(select)
  if (slot === parts.get(select)!.buttonSlot) {
    return button === 0 ? [] : [button]
  }
  return [...childrenOf(select)].filter(
    (child) => child !== button && (kindOf(child) === ELEMENT_NODE || kindOf(child) === TEXT_NODE),
  )
})

function createShadow(select: number): Parts {
  const document = ownerDocumentOf(select)
  const root = binding.attachShadow(select, 1 | 4 | 32)
  const append = (parent: number, child: number): number => {
    binding.insertBefore(parent, child, 0)
    return child
  }
  const buttonSlot = append(root, binding.createElement(document, 'slot'))
  const text = append(append(buttonSlot, binding.createElement(document, 'div')), binding.createText(document, ''))
  const popover = append(root, binding.createElement(document, 'div'))
  binding.setAttribute(popover, 'pseudo', 'picker(select)')
  const popoverSlot = append(popover, binding.createElement(document, 'slot'))
  const created = { buttonSlot, text, popover, popoverSlot, appearance: '' }
  parts.set(select, created)
  for (const id of [buttonSlot, popover, popoverSlot]) {
    owners.set(id, select)
  }
  trackShadowRoot(root)
  return created
}

function syncSelect(select: number): boolean {
  let found = parts.get(select)
  const created = found === undefined
  if (found === undefined) {
    if (!usesBaseAppearance(select)) {
      return false
    }
    found = createShadow(select)
  }
  const option = selectedOptionOf(select)
  const text = option === 0 ? '' : (getAttributeValue(option, 'label') ?? optionText(option))
  if (binding.data(found.text) !== text) {
    binding.setData(found.text, text)
  }
  return created
}

export function syncSelectPickers(root: number): void {
  let created = isHTML(root, 'select') && syncSelect(root)
  for (const select of binding.querySelectorAll(root, 'select') ?? []) {
    created = syncSelect(select) || created
  }
  if (created) {
    refreshSlots()
  }
}

function ensurePicker(select: number): Parts {
  if (syncSelect(select)) {
    refreshSlots()
  }
  return parts.get(select)!
}

function focusOption(R: Realm, option: number): void {
  if (option !== 0) {
    focus(R, option, {})
  }
}

const focusableOptions = (select: number): number[] => optionsOf(select).filter(isFocusable)

function initialOption(select: number): number {
  const options = focusableOptions(select)
  const selected = selectedOptionOf(select)
  return options.includes(selected) ? selected : (options[0] ?? 0)
}

export function showSelectPicker(R: Realm, select: number, deferFocus = false): void {
  if (!isDropDownBase(select) || isDisabled(select) || isPickerOpen(select)) {
    return
  }
  const picker = ensurePicker(select)
  showPopover(R, picker.popover, false, select)
  if (!isShowing(picker.popover)) {
    return
  }
  picker.appearance = pickerAppearance(picker.popover)
  if (deferFocus) {
    queueMicrotask(() => {
      if (isShowing(picker.popover)) {
        focusOption(R, initialOption(select))
      }
    })
  } else {
    focusOption(R, initialOption(select))
  }
}

export function hideSelectPicker(R: Realm, select: number): void {
  const popover = parts.get(select)?.popover
  if (popover !== undefined && isShowing(popover)) {
    hidePopover(R, popover, true, true, false, 0)
  }
}

export function selectPickerHidden(R: Realm, popover: number, focusPrevious: boolean): void {
  const select = owners.get(popover) ?? 0
  const focused = select === 0 ? 0 : focusedElement(ownerDocumentOf(select))
  if (focusPrevious && focused !== 0 && focused !== select && selectOf(focused) === select) {
    focus(R, select, {})
  }
}

export function updateSelectPickers(R: Realm): void {
  for (const [select, picker] of parts) {
    if (!isShowing(picker.popover) || realmOfNode(select) !== R) {
      continue
    }
    if (!isDropDownBase(select) || pickerAppearance(picker.popover) !== picker.appearance) {
      hidePopover(R, picker.popover, true, true, false, 0)
    }
  }
}

export function forgetPickers(ids: Iterable<number>): void {
  if (parts.size === 0) {
    return
  }
  for (const id of ids) {
    const picker = parts.get(id)
    if (picker !== undefined) {
      parts.delete(id)
      for (const part of [picker.buttonSlot, picker.popover, picker.popoverSlot]) {
        owners.delete(part)
      }
    }
  }
}

function sendSelectUpdateNotifications(R: Realm, select: number): void {
  queueTask(
    R,
    () => {
      setUserValidity(select, true)
      updateSelectedContents(R, select)
      fire(R, wrap(select)!, 'input', { bubbles: true, composed: true })
      fire(R, wrap(select)!, 'change', { bubbles: true })
    },
    0,
  )
}

function pickOption(R: Realm, select: number, option: number): void {
  if (isMultiple(select) || isDisabled(select) || isDisabled(option)) {
    return
  }
  selectOption(select, option)
  sendSelectUpdateNotifications(R, select)
  hideSelectPicker(R, select)
}

function owningSelect(node: number): number {
  for (let current = node; current !== 0; current = parentOf(current)) {
    if (isHTML(current, 'select')) {
      return current
    }
  }
  return 0
}

function inButton(select: number, node: number): boolean {
  const button = buttonOf(select)
  for (let current = node; current !== 0 && current !== select; current = parentOf(current)) {
    if (current === button) {
      return true
    }
  }
  return node === select
}

function optionAt(node: number): number {
  for (let current = node; current !== 0; current = parentOf(current)) {
    if (isHTML(current, 'option')) {
      return current
    }
    if (isHTML(current, 'select')) {
      return 0
    }
  }
  return 0
}

let press: { select: number; x: number; y: number } | null = null

const NEXT_KEYS: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 }
const VERTICAL_KEYS: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1 }

function stepKey(select: number, key: string): number {
  const mode = binding.computedValue(select, 'writing-mode') ?? ''
  if (mode.startsWith('vertical') || mode.startsWith('sideways')) {
    const step = VERTICAL_KEYS[key]
    return step === undefined ? 0 : mode === 'vertical-rl' || mode === 'sideways-rl' ? -step : step
  }
  return NEXT_KEYS[key] ?? 0
}

function typeahead(select: number, from: number, key: string): number {
  const options = focusableOptions(select)
  const start = options.indexOf(from)
  for (let offset = 1; offset <= options.length; offset++) {
    const option = options[(start + offset) % options.length]
    if ((binding.textContent(option) ?? '').trim().toLowerCase().startsWith(key.toLowerCase())) {
      return option
    }
  }
  return 0
}

function pickerKeydown(R: Realm, select: number, option: number, init: Record<string, unknown>): boolean {
  const key = String(init.key)
  const options = focusableOptions(select)
  const index = options.indexOf(option)
  const step = stepKey(select, key)
  if (step !== 0) {
    focusOption(R, options[index + step] ?? 0)
    return true
  }
  if (key === 'Home' || key === 'End') {
    focusOption(R, (key === 'Home' ? options[0] : options.at(-1)) ?? 0)
    return true
  }
  if (key === 'PageDown' || key === 'PageUp') {
    focusOption(R, (key === 'PageUp' ? options[0] : options.at(-1)) ?? 0)
    return true
  }
  if (key === 'Enter' || key === ' ') {
    pickOption(R, select, option)
    return true
  }
  if (key === 'Tab') {
    hideSelectPicker(R, select)
    return false
  }
  if ([...key].length === 1 && init.ctrlKey !== true && init.metaKey !== true && init.altKey !== true) {
    focusOption(R, typeahead(select, option, key))
    return true
  }
  return false
}

const OPEN_KEYS = new Set([' ', 'Enter', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'])

export function selectDefaultAction(R: Realm, node: number, type: string, init: Record<string, unknown>): boolean {
  const select = owningSelect(node)
  if (select === 0 || !isDropDownBase(select)) {
    return false
  }
  if (type === 'mousedown') {
    if ((init.button ?? 0) !== 0 || !inButton(select, node) || isDisabled(select)) {
      return false
    }
    if (isPickerOpen(select)) {
      hideSelectPicker(R, select)
    } else {
      showSelectPicker(R, select, true)
      press = { select, x: Number(init.clientX ?? 0), y: Number(init.clientY ?? 0) }
    }
    return true
  }
  if (type === 'mouseup') {
    const opened = press
    press = null
    const option = optionAt(node)
    if ((init.button ?? 0) !== 0 || option === 0 || selectOf(option) !== select || !isPickerOpen(select)) {
      return false
    }
    if (opened?.select === select && opened.x === Number(init.clientX ?? 0) && opened.y === Number(init.clientY ?? 0)) {
      return false
    }
    pickOption(R, select, option)
    return true
  }
  if (type !== 'keydown') {
    return false
  }
  if (isPickerOpen(select)) {
    const option = optionAt(node)
    return option !== 0 && selectOf(option) === select && pickerKeydown(R, select, option, init)
  }
  if (node === select && OPEN_KEYS.has(String(init.key)) && !isDisabled(select)) {
    showSelectPicker(R, select)
    return true
  }
  return false
}
