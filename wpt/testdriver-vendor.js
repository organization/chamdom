;(() => {
  const internal = window.test_driver_internal
  internal.in_automation = true

  const flatParent = (node) => node.assignedSlot ?? node.parentNode ?? node.host ?? null

  function focusFrom(target) {
    for (let node = target; node !== null; node = flatParent(node)) {
      if (node.nodeType !== Node.ELEMENT_NODE) {
        continue
      }
      node.focus({ preventScroll: true })
      if (node.matches(':focus') || node.matches(':focus-within')) {
        return
      }
    }
    document.activeElement?.blur()
  }

  const pointer = (type, target, init) =>
    target.dispatchEvent(
      new PointerEvent(type, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1 }),
    )

  internal.click = async (element, coords) => {
    const target = document.elementFromPoint(coords.x, coords.y) ?? element
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: coords.x,
      clientY: coords.y,
      view: window,
      button: 0,
    }
    pointer('pointerover', target, init)
    target.dispatchEvent(new MouseEvent('mouseover', init))
    pointer('pointerdown', target, { ...init, buttons: 1 })
    if (target.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1, detail: 1 }))) {
      focusFrom(target)
    }
    pointer('pointerup', target, init)
    target.dispatchEvent(new MouseEvent('mouseup', { ...init, detail: 1 }))
    target.dispatchEvent(new PointerEvent('click', { ...init, detail: 1, pointerId: 1, pointerType: 'mouse' }))
  }

  const KEYS = {
    '': 'Backspace',
    '': 'Tab',
    '': 'Enter',
    '': 'Enter',
    '': 'Escape',
    '': ' ',
    '': 'ArrowLeft',
    '': 'ArrowUp',
    '': 'ArrowRight',
    '': 'ArrowDown',
    '': 'Delete',
  }

  function insert(target, text) {
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
      return
    }
    const init = { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: text }
    if (!target.dispatchEvent(new InputEvent('beforeinput', init))) {
      return
    }
    try {
      target.setRangeText(text, target.selectionStart, target.selectionEnd, 'end')
    } catch {
      target.value += text
    }
    target.dispatchEvent(new InputEvent('input', { ...init, cancelable: false }))
  }

  internal.send_keys = async (element, keys) => {
    if (document.activeElement !== element) {
      focusFrom(element)
    }
    for (const char of keys) {
      const key = KEYS[char] ?? char
      const target = document.activeElement ?? document.body
      const init = { key, bubbles: true, cancelable: true, composed: true, view: window }
      const proceed = target.dispatchEvent(new KeyboardEvent('keydown', init))
      if (proceed && key.length === 1 && target.dispatchEvent(new KeyboardEvent('keypress', init))) {
        insert(target, key)
      }
      target.dispatchEvent(new KeyboardEvent('keyup', init))
    }
  }
})()
