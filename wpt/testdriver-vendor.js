(() => {
  const internal = window.test_driver_internal;
  internal.in_automation = true;

  const flatParent = (node) => node.assignedSlot ?? node.parentNode ?? node.host ?? null;

  if (window.__chamdomComputedRole !== undefined) {
    internal.get_computed_role = (element) => Promise.resolve(window.__chamdomComputedRole(element));
    internal.get_computed_label = (element) => Promise.resolve(window.__chamdomComputedLabel(element));
  }

  const send = (target, event) => window.__chamdomDispatchTrusted?.(target, event) ?? target.dispatchEvent(event);

  const frameDocument = (frame) => frame?.contentDocument ?? frame?.contentWindow?.document ?? null;
  const isFrame = (node) => node?.localName === 'iframe' || node?.localName === 'frame';

  const deepActiveElement = (doc) => {
    let active = doc.activeElement;
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  };

  const containsFocus = (node) => {
    for (let current = deepActiveElement(node.ownerDocument); current !== null; current = flatParent(current)) {
      if (current === node) {
        return true;
      }
    }
    return false;
  };

  const focusFrom = (target, click) => {
    const doc = target.ownerDocument;
    const before = deepActiveElement(doc);
    for (let node = target; node !== null; node = flatParent(node)) {
      if (node.nodeType !== Node.ELEMENT_NODE || (click && window.__chamdomClickFocusable?.(node) === false)) {
        continue;
      }
      node.focus({ preventScroll: true });
      const after = deepActiveElement(doc);
      if (after === node || (containsFocus(node) && (!click || after !== before || node.shadowRoot?.delegatesFocus))) {
        return;
      }
    }
    (click ? deepActiveElement(doc) : doc.activeElement)?.blur();
  };

  const hitTest = (doc, x, y) => {
    let target = doc.elementFromPoint(x, y);
    while (target?.shadowRoot) {
      const inner = target.shadowRoot.elementFromPoint(x, y);
      if (inner === null || inner === target) {
        break;
      }
      target = inner;
    }
    return target;
  };

  const frameOrigin = (frame) => {
    const rect = frame.getBoundingClientRect();
    const style = frame.ownerDocument.defaultView.getComputedStyle(frame);
    return [
      rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
      rect.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop),
    ];
  };

  const frameHitTest = (x, y) => {
    let target = hitTest(document, x, y);
    while (isFrame(target)) {
      const inner = frameDocument(target);
      if (inner === null || inner.documentElement === null) {
        break;
      }
      const [left, top] = frameOrigin(target);
      const view = inner.defaultView;
      if (x < left || y < top || x - left >= view.innerWidth || y - top >= view.innerHeight) {
        break;
      }
      x -= left;
      y -= top;
      target = hitTest(inner, x, y) ?? inner.documentElement;
    }
    return [target ?? document.documentElement, x, y];
  };

  const frameElementOf = (doc) => {
    try {
      return doc.defaultView?.frameElement ?? null;
    } catch {
      return null;
    }
  };

  const local = (node, x, y) => {
    for (let doc = node.ownerDocument ?? node; doc !== document;) {
      const frame = frameElementOf(doc);
      if (frame === null) {
        break;
      }
      const [left, top] = frameOrigin(frame);
      x -= left;
      y -= top;
      doc = frame.ownerDocument;
    }
    return [x, y];
  };

  const originPoint = (origin, x, y, state) => {
    if (origin === 'pointer') {
      return [x + state.x, y + state.y];
    }
    if (origin === undefined || origin === 'viewport') {
      return [x, y];
    }
    const rect = origin.getClientRects()[0] ?? origin.getBoundingClientRect();
    const view = origin.ownerDocument.defaultView;
    const center = (start, size, limit) =>
      Math.floor((Math.max(0, Math.min(start, start + size)) + Math.min(limit, Math.max(start, start + size))) / 2);
    const [left, top] = local(origin, 0, 0);
    return [
      x + center(rect.x, rect.width, view.innerWidth) - left,
      y + center(rect.y, rect.height, view.innerHeight) - top,
    ];
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  internal.click = async (element, coords) => {
    await Promise.resolve();
    pointerAction(undefined, 'mouse', { type: 'pointerMove', x: coords.x, y: coords.y });
    pointerAction(undefined, 'mouse', { type: 'pointerDown', button: 0 });
    pointerAction(undefined, 'mouse', { type: 'pointerUp', button: 0 });
    pointers.get('mouse').clicked = null;
    await settle();
  };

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
  };

  const editableControl = (target) =>
    (target.localName === 'input' || target.localName === 'textarea') &&
    target.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
    !target.readOnly &&
    !target.disabled;

  const insert = (target, text) => {
    const appends = target.type === 'email' || target.type === 'number';
    if (!editableControl(target) || (target.selectionStart === null && !appends)) {
      return;
    }
    const init = { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: text };
    if (!send(target, new InputEvent('beforeinput', init))) {
      return;
    }
    if (target.selectionStart === null) {
      target.value += text;
    } else {
      target.setRangeText(text, target.selectionStart, target.selectionEnd, 'end');
    }
    send(target, new InputEvent('input', { ...init, cancelable: false }));
  };

  const remove = (target, backward) => {
    if (!editableControl(target)) {
      return;
    }
    const value = target.value;
    let start = target.selectionStart;
    let end = target.selectionEnd;
    if (start === null || end === null) {
      return;
    }
    if (start === end) {
      if (backward) {
        start = Math.max(0, start - (/[\uDC00-\uDFFF]/.test(value[start - 1] ?? '') && start > 1 ? 2 : 1));
      } else {
        end = Math.min(value.length, end + (/[\uD800-\uDBFF]/.test(value[end] ?? '') ? 2 : 1));
      }
    }
    if (start === end) {
      return;
    }
    const inputType = backward ? 'deleteContentBackward' : 'deleteContentForward';
    const init = { bubbles: true, cancelable: true, composed: true, inputType, data: null };
    if (!send(target, new InputEvent('beforeinput', init))) {
      return;
    }
    target.setRangeText('', start, end, 'end');
    send(target, new InputEvent('input', { ...init, cancelable: false }));
  };

  const MODIFIERS = { '\uE008': 'shiftKey', '\uE009': 'ctrlKey', '\uE00A': 'altKey', '\uE03D': 'metaKey' };
  const MODIFIER_KEYS = { shiftKey: 'Shift', ctrlKey: 'Control', altKey: 'Alt', metaKey: 'Meta' };
  const modifiers = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };

  const keyTarget = () => {
    let target = document.activeElement ?? document.body;
    for (let inner = frameDocument(target); inner !== null; inner = frameDocument(target)) {
      target = inner.activeElement ?? inner.body;
    }
    return target;
  };

  const keyEvent = (target, type, init) => {
    const view = target.ownerDocument.defaultView;
    return new view.KeyboardEvent(type, { ...init, view });
  };

  const keyDown = (char) => {
    const modifier = MODIFIERS[char];
    if (modifier !== undefined) {
      modifiers[modifier] = true;
    }
    const key = modifier === undefined ? (KEYS[char] ?? char) : MODIFIER_KEYS[modifier];
    const target = keyTarget();
    const init = { key, bubbles: true, cancelable: true, composed: true, ...modifiers };
    const proceed = send(target, keyEvent(target, 'keydown', init));
    if (proceed && key.length === 1 && send(target, keyEvent(target, 'keypress', init))) {
      insert(target, key);
    } else if (proceed && (key === 'Backspace' || key === 'Delete')) {
      remove(target, key === 'Backspace');
    }
  };

  const keyUp = (char) => {
    const modifier = MODIFIERS[char];
    if (modifier !== undefined) {
      modifiers[modifier] = false;
    }
    const key = modifier === undefined ? (KEYS[char] ?? char) : MODIFIER_KEYS[modifier];
    const target = keyTarget();
    send(target, keyEvent(target, 'keyup', { key, bubbles: true, cancelable: true, composed: true, ...modifiers }));
  };

  internal.send_keys = async (element, keys) => {
    await Promise.resolve();
    if (document.activeElement !== element) {
      focusFrom(element);
    }
    for (const char of keys) {
      keyDown(char);
      keyUp(char);
    }
    await settle();
  };

  const pointers = new Map();

  const userScrollable = (overflow) => overflow === 'auto' || overflow === 'scroll';

  const canScroll = (element, overflowX, overflowY, deltaX, deltaY) => {
    const room = (overflow, delta, offset, size, client) =>
      delta !== 0 && userScrollable(overflow) && (delta > 0 ? offset < size - client : offset > 0);
    return (
      room(overflowX, deltaX, Math.abs(element.scrollLeft), element.scrollWidth, element.clientWidth) ||
      room(overflowY, deltaY, element.scrollTop, element.scrollHeight, element.clientHeight)
    );
  };

  const userScroll = (target, deltaX, deltaY, before = () => {}) => {
    const doc = target.ownerDocument ?? target;
    const view = doc.defaultView;
    const root = doc.documentElement;
    for (let node = target; node !== null; node = flatParent(node)) {
      if (node.nodeType !== Node.ELEMENT_NODE || node === root || node === doc.body) {
        continue;
      }
      const style = view.getComputedStyle(node);
      if (canScroll(node, style.overflowX, style.overflowY, deltaX, deltaY)) {
        before();
        node.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
        return;
      }
      const contained = (overflow, behavior, delta) =>
        delta !== 0 && overflow !== 'visible' && overflow !== 'clip' && (behavior ?? 'auto') !== 'auto';
      if (
        contained(style.overflowX, style.overscrollBehaviorX, deltaX) ||
        contained(style.overflowY, style.overscrollBehaviorY, deltaY)
      ) {
        return;
      }
    }
    let style = view.getComputedStyle(root);
    if (style.overflowX === 'visible' && style.overflowY === 'visible' && doc.body !== null) {
      style = view.getComputedStyle(doc.body);
    }
    const viewport = (overflow) => (overflow === 'visible' ? 'auto' : overflow);
    const scroller = doc.scrollingElement ?? root;
    if (canScroll(scroller, viewport(style.overflowX), viewport(style.overflowY), deltaX, deltaY)) {
      before();
      view.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
    } else if (view.frameElement !== null && view !== window) {
      userScroll(view.frameElement, deltaX, deltaY, before);
    }
  };

  const transactionEnded = (transaction) => {
    const target = transaction.target;
    if (!target.isConnected) {
      return true;
    }
    const removed = transaction.observer
      .takeRecords()
      .some((record) => [...record.removedNodes].some((node) => node.contains(target)));
    const display = target.ownerDocument.defaultView.getComputedStyle(target).display;
    return removed || display === 'none' || display === 'contents';
  };

  const wheelAction = (action, transaction) => {
    const [x, y] = originPoint(action.origin, action.x ?? 0, action.y ?? 0);
    const [hit] = frameHitTest(x, y);
    if (transaction.target !== null && transactionEnded(transaction)) {
      transaction.observer.disconnect();
      transaction.target = null;
    }
    if (transaction.target === null) {
      transaction.target = hit;
      transaction.observer = new MutationObserver(() => {});
      transaction.observer.observe(transaction.target.ownerDocument, { childList: true, subtree: true });
    }
    const target = transaction.target;
    const view = target.ownerDocument.defaultView;
    const [clientX, clientY] = local(target, x, y);
    const deltaX = action.deltaX ?? 0;
    const deltaY = action.deltaY ?? 0;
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
    };
    if (send(target, new view.WheelEvent('wheel', init))) {
      userScroll(target, deltaX, deltaY);
    }
  };

  const touchEvent = (type, state, pressed) => {
    const target = state.touchTarget;
    const view = target.ownerDocument.defaultView;
    const [clientX, clientY] = local(target, state.x, state.y);
    const touch = new view.Touch({
      identifier: state.touchId,
      target,
      clientX,
      clientY,
      pageX: clientX + view.scrollX,
      pageY: clientY + view.scrollY,
      screenX: state.x,
      screenY: state.y,
    });
    const touches = pressed ? [touch] : [];
    return send(
      target,
      new view.TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view,
        touches,
        targetTouches: touches,
        changedTouches: [touch],
        ...modifiers,
      }),
    );
  };

  const pans = (target, deltaX, deltaY) => {
    for (let node = target; node !== null; node = flatParent(node)) {
      if (node.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }
      const value = node.ownerDocument.defaultView.getComputedStyle(node).touchAction || 'auto';
      const allows = (axis) => value === 'auto' || value === 'manipulation' || value.includes(`pan-${axis}`);
      const horizontal = deltaX !== 0 && (allows('x') || allows('left') || allows('right'));
      const vertical = deltaY !== 0 && (allows('y') || allows('up') || allows('down'));
      if (!horizontal && !vertical) {
        return false;
      }
    }
    return true;
  };

  let nextTouchId = 0;

  const commonAncestor = (a, b) => {
    for (let node = a; node !== null; node = flatParent(node)) {
      for (let other = b; other !== null; other = flatParent(other)) {
        if (node === other) {
          return node;
        }
      }
    }
    return b;
  };

  const pointerAction = (id, pointerType, action) => {
    const key = pointerType === 'mouse' ? pointerType : id;
    let state = pointers.get(key);
    if (state === undefined) {
      state = { x: 0, y: 0, buttons: 0, down: null, clicked: null, clicks: 0, touchTarget: null, touchId: 0 };
      pointers.set(key, state);
    }
    const touch = pointerType === 'touch';
    const at = () => (touch && state.down !== null ? state.down : frameHitTest(state.x, state.y)[0]);
    const init = (target, button) => {
      const [clientX, clientY] = local(target, state.x, state.y);
      return {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: target.ownerDocument.defaultView,
        clientX,
        clientY,
        button,
        buttons: state.buttons,
        pointerId: pointerType === 'mouse' ? 1 : 2,
        pointerType,
        ...modifiers,
      };
    };
    const pointer = (type, target, button) =>
      send(
        target,
        new target.ownerDocument.defaultView.PointerEvent(type, {
          ...init(target, button),
          isPrimary: true,
          width: 1,
          height: 1,
          cancelable: type !== 'pointercancel',
        }),
      );
    const mouse = (type, target, button, extra) =>
      send(target, new target.ownerDocument.defaultView.MouseEvent(type, { ...init(target, button), ...extra }));
    if (action.type === 'pointerMove') {
      const [fromX, fromY] = [state.x, state.y];
      [state.x, state.y] = originPoint(action.origin, action.x ?? 0, action.y ?? 0, state);
      if (touch && state.touchTarget === null) {
        return;
      }
      if (!state.canceled) {
        const target = at();
        pointer('pointermove', target, -1);
        if (!touch) {
          mouse('mousemove', target, 0);
        }
      }
      const [deltaX, deltaY] = [fromX - state.x, fromY - state.y];
      if (
        touch &&
        state.touchTarget.isConnected &&
        touchEvent('touchmove', state, true) &&
        pans(state.touchTarget, deltaX, deltaY)
      ) {
        userScroll(state.touchTarget, deltaX, deltaY, () => {
          if (!state.canceled && state.down !== null) {
            state.canceled = true;
            pointer('pointercancel', state.down, -1);
          }
        });
      }
    } else if (action.type === 'pointerDown') {
      const target = at();
      state.buttons |= 1 << (action.button ?? 0);
      state.down = target;
      state.canceled = false;
      pointer('pointerdown', target, action.button ?? 0);
      if (touch) {
        state.touchTarget = target;
        state.touchId = nextTouchId++;
        touchEvent('touchstart', state, true);
        window.__chamdomScrollGesture?.(true);
      }
      if (mouse('mousedown', target, action.button ?? 0, { detail: 1 })) {
        focusFrom(target, true);
      }
    } else if (action.type === 'pointerUp') {
      const target = at();
      const button = action.button ?? 0;
      const canceled = state.canceled;
      state.buttons &= ~(1 << button);
      state.down = touch ? null : state.down;
      if (!canceled) {
        pointer('pointerup', target, button);
      }
      if (touch && state.touchTarget !== null) {
        touchEvent('touchend', state, false);
        state.touchTarget = null;
        window.__chamdomScrollGesture?.(false);
      }
      const up = touch ? frameHitTest(state.x, state.y)[0] : target;
      if (canceled) {
        state.down = null;
        return;
      }
      mouse('mouseup', up, button, { detail: 1 });
      const down = touch ? target : state.down;
      if (down !== null) {
        const clicked = commonAncestor(down, up);
        state.clicks = button === 0 && clicked === state.clicked ? state.clicks + 1 : 1;
        state.clicked = button === 0 ? clicked : null;
        const view = clicked.ownerDocument.defaultView;
        send(
          clicked,
          new view.PointerEvent(button === 0 ? 'click' : 'auxclick', {
            ...init(clicked, button),
            detail: state.clicks,
          }),
        );
        if (state.clicks === 2) {
          mouse('dblclick', clicked, button, { detail: 2 });
        }
      }
      if (button === 2) {
        send(up, new up.ownerDocument.defaultView.PointerEvent('contextmenu', init(up, button)));
      }
      state.down = null;
    }
  };

  internal.action_sequence = async (sources) => {
    await Promise.resolve();
    for (const state of pointers.values()) {
      state.clicked = null;
    }
    const ticks = Math.max(0, ...sources.map((source) => source.actions.length));
    const wheel = sources.some((source) => source.type === 'wheel');
    if (wheel) {
      window.__chamdomScrollGesture?.(true);
    }
    const transactions = new Map(sources.map((source) => [source, { target: null, observer: null }]));
    for (let tick = 0; tick < ticks; tick++) {
      for (const source of sources) {
        const action = source.actions[tick];
        if (action === undefined || action.type === 'pause') {
          continue;
        }
        if (source.type === 'key') {
          if (action.type === 'keyDown') {
            keyDown(action.value);
          } else if (action.type === 'keyUp') {
            keyUp(action.value);
          }
        } else if (source.type === 'pointer') {
          pointerAction(source.id, source.parameters?.pointerType ?? 'mouse', action);
        } else if (source.type === 'wheel' && action.type === 'scroll') {
          wheelAction(action, transactions.get(source));
        }
      }
    }
    for (const transaction of transactions.values()) {
      transaction.observer?.disconnect();
    }
    if (wheel) {
      window.__chamdomScrollGesture?.(false);
    }
    await settle();
  };
})();
