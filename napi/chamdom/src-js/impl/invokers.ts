import { IFACE } from '../generated/ids';
import { binding, elementLocalName } from '../native';
import { Platform } from '../platform';
import { ownerDocumentOf, wrap } from '../wrap';
import { closeDialog, requestCloseDialog, showModalDialog } from './dialog';
import { getAttributeValue, removeAttributeValue, setAttributeValue } from './element';
import { fire } from './events';
import { attrAssociatedElement } from './aria';
import { embeddedImplementations } from './embedded';
import { formOwner, isDisabled } from './forms';
import { inputType, isSteppable, stepControl } from './input-types';
import { scrollByPage } from './geometry';
import { asciiLowercase, idOfSelf } from './node';
import { resolveReferenceTarget } from './shadow';
import { fullscreenElementOf, fullscreenImplementations } from './fullscreen';
import {
  connected,
  fullyActive,
  hidePopover,
  isButton,
  isHTMLElement,
  isShowing,
  popoverTargetActivation,
  setAssociatedElement,
  showPopover,
  validity,
  wrapOrNull,
} from './popover';
import type { Realm } from '../types/realm';

export const InvokerCommand = {
  POPOVER: ['toggle-popover', 'show-popover', 'hide-popover'],
  DIALOG: ['close', 'request-close', 'show-modal'],
  DETAILS: ['toggle', 'open', 'close'],
  STEP: ['step-up', 'step-down'],
  MEDIA: ['play-pause', 'play', 'pause', 'toggle-muted'],
  FULLSCREEN: ['toggle-fullscreen', 'request-fullscreen', 'exit-fullscreen'],
  SCROLL: [
    'page-up',
    'page-down',
    'page-left',
    'page-right',
    'page-block-start',
    'page-block-end',
    'page-inline-start',
    'page-inline-end',
  ],
} as const;

const COMMANDS: readonly string[] = Object.values(InvokerCommand).flat();

const hasCommand = (list: readonly string[], command: string): boolean => list.includes(command);

export const commandState = (id: number): string => {
  const value = getAttributeValue(id, 'command') ?? '';
  if (value.startsWith('--')) {
    return value;
  }
  const lowered = asciiLowercase(value);
  return COMMANDS.includes(lowered) ? lowered : '';
};

const isValidCommand = (command: string, target: number): boolean => {
  if (command.startsWith('--')) {
    return true;
  }
  if (command === '' || !isHTMLElement(target)) {
    return false;
  }
  const name = elementLocalName(target);
  return (
    hasCommand(InvokerCommand.POPOVER, command) ||
    hasCommand(InvokerCommand.SCROLL, command) ||
    hasCommand(InvokerCommand.FULLSCREEN, command) ||
    (name === 'dialog' && hasCommand(InvokerCommand.DIALOG, command)) ||
    (name === 'details' && hasCommand(InvokerCommand.DETAILS, command)) ||
    ((name === 'audio' || name === 'video') && hasCommand(InvokerCommand.MEDIA, command)) ||
    (isSteppable(target) && hasCommand(InvokerCommand.STEP, command))
  );
};

const scrollCommand = (R: Realm, target: number, command: string): void => {
  const vertical = (binding.computedValue(target, 'writing-mode') ?? '').startsWith('vertical');
  const block = binding.computedValue(target, 'writing-mode') === 'vertical-rl' ? -1 : 1;
  const inline = binding.computedValue(target, 'direction') === 'rtl' ? -1 : 1;
  const sign = command.endsWith('-up') || command.endsWith('-left') || command.endsWith('-start') ? -1 : 1;
  if (command === 'page-up' || command === 'page-down') {
    scrollByPage(R, target, 0, sign);
  } else if (command === 'page-left' || command === 'page-right') {
    scrollByPage(R, target, sign, 0);
  } else if (command.startsWith('page-block-')) {
    scrollByPage(R, target, vertical ? sign * block : 0, vertical ? 0 : sign);
  } else {
    scrollByPage(R, target, vertical ? 0 : sign * inline, vertical ? sign * inline : 0);
  }
};

const mediaCommand = (R: Realm, target: number, command: string): void => {
  const media = embeddedImplementations.HTMLMediaElement;
  const self = platformOf(target);
  if (command === 'toggle-muted') {
    media.set_muted(R, self, !media.get_muted(R, self));
  } else if (command === 'pause' || (command === 'play-pause' && !media.get_paused(R, self))) {
    media.pause(R, self);
  } else {
    media.play(R, self).catch(() => {});
  }
};

const fullscreenCommand = (R: Realm, target: number, command: string): void => {
  const document = ownerDocumentOf(target);
  if (fullscreenElementOf(document) === target) {
    if (command !== 'request-fullscreen') {
      fullscreenImplementations.Document.exitFullscreen(R, platformOf(document)).catch(() => {});
    }
  } else if (command !== 'exit-fullscreen') {
    fullscreenImplementations.Element.requestFullscreen(R, platformOf(target)).catch(() => {});
  }
};

const platformOf = (id: number): Platform => Platform.unwrap(wrap(id)!)!;

const runCommand = (R: Realm, id: number, target: number): void => {
  const command = commandState(id);
  if (!isValidCommand(command, target)) {
    return;
  }
  if (
    !fire(R, wrap(target)!, 'command', { cancelable: true, command, source: wrap(id) }, IFACE.CommandEvent) ||
    !connected(target) ||
    command.startsWith('--')
  ) {
    return;
  }
  if (command === 'hide-popover' || (command === 'toggle-popover' && isShowing(target))) {
    if (validity(target, true, 0) === true) {
      hidePopover(R, target, true, true, false, id);
    }
  } else if (command === 'show-popover' || command === 'toggle-popover') {
    if (validity(target, false, 0) === true) {
      showPopover(R, target, false, id);
    }
  } else if (hasCommand(InvokerCommand.SCROLL, command)) {
    scrollCommand(R, target, command);
  } else if (hasCommand(InvokerCommand.MEDIA, command)) {
    mediaCommand(R, target, command);
  } else if (hasCommand(InvokerCommand.FULLSCREEN, command)) {
    fullscreenCommand(R, target, command);
  } else if (hasCommand(InvokerCommand.STEP, command)) {
    stepControl(R, target, command === 'step-up');
  } else if (elementLocalName(target) === 'details') {
    const open = getAttributeValue(target, 'open') !== null;
    if (open && command !== 'open') {
      removeAttributeValue(R, target, 'open');
    } else if (!open && command !== 'close') {
      setAttributeValue(R, target, 'open', '');
    }
  } else if (!isShowing(target)) {
    const open = getAttributeValue(target, 'open') !== null;
    const value = getAttributeValue(id, 'value');
    if (command === 'close' && open) {
      closeDialog(R, target, value, id);
    } else if (command === 'request-close' && open) {
      requestCloseDialog(target, value, id);
    } else if (command === 'show-modal' && !open) {
      showModalDialog(R, target, id);
    }
  }
};

export const hasButtonState = (id: number): boolean =>
  elementLocalName(id) === 'button'
    ? asciiLowercase(getAttributeValue(id, 'type') ?? '') === 'button'
    : inputType(id) === 'button';

export const invokerActivation = (R: Realm, id: number, eventTarget: number): void => {
  if (!isButton(id) || isDisabled(id) || !fullyActive(ownerDocumentOf(id))) {
    return;
  }
  if (formOwner(id) !== 0 && !hasButtonState(id)) {
    return;
  }
  const target =
    elementLocalName(id) === 'button' ? resolveReferenceTarget(attrAssociatedElement(id, 'commandfor')) : 0;
  if (target !== 0) {
    runCommand(R, id, target);
  } else {
    popoverTargetActivation(R, id, eventTarget);
  }
};

export const invokerImplementations = {
  HTMLButtonElement: {
    get_command(_: Realm, self: Platform): string {
      const command = commandState(idOfSelf(self));
      return command.startsWith('--') ? getAttributeValue(idOfSelf(self), 'command')! : command;
    },
    get_commandForElement: (_: Realm, self: Platform) =>
      wrapOrNull(attrAssociatedElement(idOfSelf(self), 'commandfor')),
    set_commandForElement: (R: Realm, self: Platform, value: object | null) =>
      setAssociatedElement(R, idOfSelf(self), 'commandfor', value),
  },
};
