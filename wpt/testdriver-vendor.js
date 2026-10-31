;(() => {
  const internal = window.test_driver_internal
  internal.in_automation = true

  const flatParent = (node) => node.assignedSlot ?? node.parentNode ?? node.host ?? null

  if (window.__chamdomComputedRole !== undefined) {
    internal.get_computed_role = async (element) => window.__chamdomComputedRole(element)
    internal.get_computed_label = async (element) => window.__chamdomComputedLabel(element)
  }

  const send = (target, event) => window.__chamdomDispatchTrusted?.(target, event) ?? target.dispatchEvent(event)

  function deepActiveElement() {
    let active = document.activeElement
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement
    }
    return active
  }

  function containsFocus(node) {
    for (let current = deepActiveElement(); current !== null; current = flatParent(current)) {
      if (current === node) {
        return true
      }
    }
    return false
  }

  function focusFrom(target, click) {
    const before = deepActiveElement()
    for (let node = target; node !== null; node = flatParent(node)) {
      if (node.nodeType !== Node.ELEMENT_NODE) {
        continue
      }
      node.focus({ preventScroll: true })
      const after = deepActiveElement()
      if (after === node || (containsFocus(node) && (!click || after !== before || node.shadowRoot?.delegatesFocus))) {
        return
      }
    }
    ;(click ? deepActiveElement() : document.activeElement)?.blur()
  }

  const contains = (element, x, y) => {
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
  }

  function hitTest(x, y) {
    let target = document.elementFromPoint(x, y)
    while (target?.shadowRoot) {
      const inner = [...target.shadowRoot.querySelectorAll('*')].findLast((element) => contains(element, x, y))
      if (inner === undefined) {
        break
      }
      target = inner
    }
    return target
  }

  const pointer = (type, target, init) =>
    send(
      target,
      new PointerEvent(type, { pointerId: 1, pointerType: 'mouse', ...init, isPrimary: true, width: 1, height: 1 }),
    )

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  internal.click = async (element, coords) => {
    await Promise.resolve()
    const target = hitTest(coords.x, coords.y) ?? element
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
    send(target, new MouseEvent('mouseover', init))
    pointer('pointerdown', target, { ...init, buttons: 1 })
    if (send(target, new MouseEvent('mousedown', { ...init, buttons: 1, detail: 1 }))) {
      focusFrom(target, true)
    }
    pointer('pointerup', target, init)
    send(target, new MouseEvent('mouseup', { ...init, detail: 1 }))
    send(target, new PointerEvent('click', { ...init, detail: 1, pointerId: 1, pointerType: 'mouse' }))
    await settle()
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
    '': 'PageUp',
    '': 'PageDown',
    '': 'End',
    '': 'Home',
  }

  function insert(target, text) {
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
      return
    }
    const init = { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: text }
    if (!send(target, new InputEvent('beforeinput', init))) {
      return
    }
    try {
      target.setRangeText(text, target.selectionStart, target.selectionEnd, 'end')
    } catch {
      target.value += text
    }
    send(target, new InputEvent('input', { ...init, cancelable: false }))
  }

  function remove(target, backward) {
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
      return
    }
    const value = target.value
    let start = target.selectionStart
    let end = target.selectionEnd
    if (start === null || end === null) {
      return
    }
    if (start === end) {
      if (backward) {
        start = Math.max(0, start - (/[\uDC00-\uDFFF]/.test(value[start - 1] ?? '') && start > 1 ? 2 : 1))
      } else {
        end = Math.min(value.length, end + (/[\uD800-\uDBFF]/.test(value[end] ?? '') ? 2 : 1))
      }
    }
    if (start === end) {
      return
    }
    const inputType = backward ? 'deleteContentBackward' : 'deleteContentForward'
    const init = { bubbles: true, cancelable: true, composed: true, inputType, data: null }
    if (!send(target, new InputEvent('beforeinput', init))) {
      return
    }
    target.setRangeText('', start, end, 'end')
    send(target, new InputEvent('input', { ...init, cancelable: false }))
  }

  const MODIFIERS = { '\uE008': 'shiftKey', '\uE009': 'ctrlKey', '\uE00A': 'altKey', '\uE03D': 'metaKey' }
  const MODIFIER_KEYS = { shiftKey: 'Shift', ctrlKey: 'Control', altKey: 'Alt', metaKey: 'Meta' }
  const modifiers = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false }

  const frameDocument = (frame) => frame?.contentDocument ?? frame?.contentWindow?.document ?? null

  function keyTarget() {
    let target = document.activeElement ?? document.body
    for (let inner = frameDocument(target); inner !== null; inner = frameDocument(target)) {
      target = inner.activeElement ?? inner.body
    }
    return target
  }

  const keyEvent = (target, type, init) => {
    const view = target.ownerDocument.defaultView
    return new view.KeyboardEvent(type, { ...init, view })
  }

  function keyDown(char) {
    const modifier = MODIFIERS[char]
    if (modifier !== undefined) {
      modifiers[modifier] = true
    }
    const key = modifier === undefined ? (KEYS[char] ?? char) : MODIFIER_KEYS[modifier]
    const target = keyTarget()
    const init = { key, bubbles: true, cancelable: true, composed: true, ...modifiers }
    const proceed = send(target, keyEvent(target, 'keydown', init))
    if (proceed && key.length === 1 && send(target, keyEvent(target, 'keypress', init))) {
      insert(target, key)
    } else if (proceed && (key === 'Backspace' || key === 'Delete')) {
      remove(target, key === 'Backspace')
    }
  }

  function keyUp(char) {
    const modifier = MODIFIERS[char]
    if (modifier !== undefined) {
      modifiers[modifier] = false
    }
    const key = modifier === undefined ? (KEYS[char] ?? char) : MODIFIER_KEYS[modifier]
    const target = keyTarget()
    send(target, keyEvent(target, 'keyup', { key, bubbles: true, cancelable: true, composed: true, ...modifiers }))
  }

  internal.send_keys = async (element, keys) => {
    await Promise.resolve()
    if (document.activeElement !== element) {
      focusFrom(element)
    }
    for (const char of keys) {
      keyDown(char)
      keyUp(char)
    }
    await settle()
  }

  const pointers = new Map()

  const userScrollable = (overflow) => overflow === 'auto' || overflow === 'scroll'

  function canScroll(element, overflowX, overflowY, deltaX, deltaY) {
    const room = (overflow, delta, offset, size, client) =>
      delta !== 0 && userScrollable(overflow) && (delta > 0 ? offset < size - client : offset > 0)
    return (
      room(overflowX, deltaX, Math.abs(element.scrollLeft), element.scrollWidth, element.clientWidth) ||
      room(overflowY, deltaY, element.scrollTop, element.scrollHeight, element.clientHeight)
    )
  }

  function userScroll(target, deltaX, deltaY) {
    const doc = target.ownerDocument ?? target
    const view = doc.defaultView
    const root = doc.documentElement
    for (let node = target; node !== null; node = flatParent(node)) {
      if (node.nodeType !== Node.ELEMENT_NODE || node === root || node === doc.body) {
        continue
      }
      const style = view.getComputedStyle(node)
      if (canScroll(node, style.overflowX, style.overflowY, deltaX, deltaY)) {
        node.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' })
        return
      }
    }
    let style = view.getComputedStyle(root)
    if (style.overflowX === 'visible' && style.overflowY === 'visible' && doc.body !== null) {
      style = view.getComputedStyle(doc.body)
    }
    const viewport = (overflow) => (overflow === 'visible' ? 'auto' : overflow)
    const scroller = doc.scrollingElement ?? root
    if (canScroll(scroller, viewport(style.overflowX), viewport(style.overflowY), deltaX, deltaY)) {
      view.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' })
    } else if (view.frameElement !== null && view !== window) {
      userScroll(view.frameElement, deltaX, deltaY)
    }
  }

  function frameHitTest(x, y) {
    let target = hitTest(x, y)
    while (target !== null && (target.localName === 'iframe' || target.localName === 'frame')) {
      const inner = frameDocument(target)
      if (inner === null || inner.documentElement === null) {
        break
      }
      const rect = target.getBoundingClientRect()
      const style = getComputedStyle(target)
      x -= rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft)
      y -= rect.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop)
      target = inner.elementFromPoint(x, y) ?? inner.documentElement
    }
    return [target, x, y]
  }

  function transactionEnded(transaction) {
    const target = transaction.target
    if (!target.isConnected) {
      return true
    }
    const removed = transaction.observer
      .takeRecords()
      .some((record) => [...record.removedNodes].some((node) => node.contains(target)))
    const display = target.ownerDocument.defaultView.getComputedStyle(target).display
    return removed || display === 'none' || display === 'contents'
  }

  function wheelAction(action, transaction) {
    let x = action.x ?? 0
    let y = action.y ?? 0
    if (action.origin !== undefined && action.origin !== 'viewport') {
      const rect = action.origin.getBoundingClientRect()
      x += Math.round(rect.x + rect.width / 2)
      y += Math.round(rect.y + rect.height / 2)
    }
    const [hit, clientX, clientY] = frameHitTest(x, y)
    if (transaction.target !== null && transactionEnded(transaction)) {
      transaction.observer.disconnect()
      transaction.target = null
    }
    if (transaction.target === null) {
      transaction.target = hit ?? document.documentElement
      transaction.observer = new MutationObserver(() => {})
      transaction.observer.observe(transaction.target.ownerDocument, { childList: true, subtree: true })
    }
    const target = transaction.target
    const view = target.ownerDocument.defaultView
    const deltaX = action.deltaX ?? 0
    const deltaY = action.deltaY ?? 0
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view,
      clientX,
      clientY,
      deltaX,
      deltaY,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      ...modifiers,
    }
    if (send(target, new view.WheelEvent('wheel', init))) {
      userScroll(target, deltaX, deltaY)
    }
  }

  function touchEvent(type, state, pressed) {
    const touch = new Touch({
      identifier: state.touchId,
      target: state.touchTarget,
      clientX: state.x,
      clientY: state.y,
      pageX: state.x + window.scrollX,
      pageY: state.y + window.scrollY,
      screenX: state.x,
      screenY: state.y,
    })
    const touches = pressed ? [touch] : []
    return send(
      state.touchTarget,
      new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        touches,
        targetTouches: touches,
        changedTouches: [touch],
        ...modifiers,
      }),
    )
  }

  let nextTouchId = 0

  function commonAncestor(a, b) {
    for (let node = a; node !== null; node = flatParent(node)) {
      for (let other = b; other !== null; other = flatParent(other)) {
        if (node === other) {
          return node
        }
      }
    }
    return b
  }

  function pointerAction(id, pointerType, action) {
    const key = pointerType === 'mouse' ? pointerType : id
    let state = pointers.get(key)
    if (state === undefined) {
      state = {
        x: 0,
        y: 0,
        buttons: 0,
        down: null,
        over: null,
        clicked: null,
        clicks: 0,
        touchTarget: null,
        touchId: 0,
      }
      pointers.set(key, state)
    }
    const at = () => hitTest(state.x, state.y) ?? document.documentElement
    const init = (button) => ({
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: state.x,
      clientY: state.y,
      button,
      buttons: state.buttons,
      pointerId: pointerType === 'mouse' ? 1 : 2,
      pointerType,
      ...modifiers,
    })
    if (action.type === 'pointerMove') {
      let x = action.x ?? 0
      let y = action.y ?? 0
      if (action.origin === 'pointer') {
        x += state.x
        y += state.y
      } else if (action.origin !== undefined && action.origin !== 'viewport') {
        const rect = action.origin.getBoundingClientRect()
        x += Math.round(rect.x + rect.width / 2)
        y += Math.round(rect.y + rect.height / 2)
      }
      const [fromX, fromY] = [state.x, state.y]
      state.x = x
      state.y = y
      if (pointerType === 'touch' && state.touchTarget !== null && state.touchTarget.isConnected) {
        if (touchEvent('touchmove', state, true)) {
          userScroll(state.touchTarget, fromX - x, fromY - y)
        }
      }
      const target = at()
      if (target !== state.over) {
        if (state.over !== null && state.over.isConnected) {
          pointer('pointerout', state.over, init(-1))
          send(state.over, new MouseEvent('mouseout', init(0)))
        }
        pointer('pointerover', target, init(-1))
        send(target, new MouseEvent('mouseover', init(0)))
        state.over = target
      }
      pointer('pointermove', target, init(-1))
      send(target, new MouseEvent('mousemove', init(0)))
    } else if (action.type === 'pointerDown') {
      const target = at()
      state.buttons |= 1 << (action.button ?? 0)
      state.down = target
      pointer('pointerdown', target, init(action.button ?? 0))
      if (pointerType === 'touch') {
        state.touchTarget = target
        state.touchId = nextTouchId++
        touchEvent('touchstart', state, true)
        window.__chamdomScrollGesture?.(true)
      }
      if (send(target, new MouseEvent('mousedown', { ...init(action.button ?? 0), detail: 1 }))) {
        focusFrom(target, true)
      }
    } else if (action.type === 'pointerUp') {
      const target = at()
      const button = action.button ?? 0
      state.buttons &= ~(1 << button)
      pointer('pointerup', target, init(button))
      if (pointerType === 'touch' && state.touchTarget !== null) {
        touchEvent('touchend', state, false)
        state.touchTarget = null
        window.__chamdomScrollGesture?.(false)
      }
      send(target, new MouseEvent('mouseup', { ...init(button), detail: 1 }))
      if (state.down !== null) {
        const clicked = commonAncestor(state.down, target)
        state.clicks = button === 0 && clicked === state.clicked ? state.clicks + 1 : 1
        state.clicked = button === 0 ? clicked : null
        send(clicked, new PointerEvent(button === 0 ? 'click' : 'auxclick', { ...init(button), detail: state.clicks }))
        if (state.clicks === 2) {
          send(clicked, new MouseEvent('dblclick', { ...init(button), detail: 2 }))
        }
      }
      if (button === 2) {
        send(target, new PointerEvent('contextmenu', init(button)))
      }
      state.down = null
    }
  }

  internal.action_sequence = async (sources) => {
    await Promise.resolve()
    for (const state of pointers.values()) {
      state.clicked = null
    }
    const ticks = Math.max(0, ...sources.map((source) => source.actions.length))
    const wheel = sources.some((source) => source.type === 'wheel')
    if (wheel) {
      window.__chamdomScrollGesture?.(true)
    }
    const transactions = new Map(sources.map((source) => [source, { target: null, observer: null }]))
    for (let tick = 0; tick < ticks; tick++) {
      for (const source of sources) {
        const action = source.actions[tick]
        if (action === undefined || action.type === 'pause') {
          continue
        }
        if (source.type === 'key') {
          if (action.type === 'keyDown') {
            keyDown(action.value)
          } else if (action.type === 'keyUp') {
            keyUp(action.value)
          }
        } else if (source.type === 'pointer') {
          pointerAction(source.id, source.parameters?.pointerType ?? 'mouse', action)
        } else if (source.type === 'wheel' && action.type === 'scroll') {
          wheelAction(action, transactions.get(source))
        }
      }
    }
    for (const transaction of transactions.values()) {
      transaction.observer?.disconnect()
    }
    if (wheel) {
      window.__chamdomScrollGesture?.(false)
    }
    await settle()
  }
})()
