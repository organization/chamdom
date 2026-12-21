'use strict';
const $defineProperty = Object.defineProperty;
const $getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const $getPrototypeOf = Object.getPrototypeOf;
const $create = Object.create;
const $freeze = Object.freeze;
const $isArray = Array.isArray;
const $ArrayPrototype = Array.prototype;
const $SetPrototype = Set.prototype;
const $IteratorPrototype = $getPrototypeOf($getPrototypeOf([][Symbol.iterator]()));
const $iterator = Symbol.iterator;
const $toStringTag = Symbol.toStringTag;
const $unscopables = Symbol.unscopables;
const $hasOwn = Object.hasOwn;
const $apply = Reflect.apply;
const $ownKeys = Reflect.ownKeys;

const $method = (target, name, value) =>
  $defineProperty(target, name, { value, writable: true, enumerable: true, configurable: true });
const $accessor = (target, name, holder) => {
  const descriptor = $getOwnPropertyDescriptor(holder, name);
  descriptor.enumerable = true;
  $defineProperty(target, name, descriptor);
};
const $constant = (target, name, value) =>
  $defineProperty(target, name, { value, writable: false, enumerable: true, configurable: false });

const $dictionaryKey = Symbol('dictionary');
// HACK: V8 copies an object's property table for every property added while the object has fast properties, so
// installing hundreds of members is quadratic. Deleting a property switches the object to dictionary properties, and
// V8 turns a prototype back into fast properties when code first uses it.
const $dictionaryMode = (target) => {
  target[$dictionaryKey] = 0;
  delete target[$dictionaryKey];
};

function $eventHandler(target, name, start, end) {
  if (I.EventTarget === undefined || I.EventTarget.getEventHandler === undefined) {
    return;
  }
  const type = name.slice(2);
  const label = `${name} accessor`;
  $accessor(target, name, {
    get [name]() {
      return I.EventTarget.getEventHandler(R, $t(this ?? R.global, start, end, label), type);
    },
    set [name](value) {
      I.EventTarget.setEventHandler(R, $t(this ?? R.global, start, end, label), type, value);
    },
  });
}

function $illegal(name) {
  return new TypeError(`Illegal invocation: the receiver is not a valid instance of ${name}.`);
}

function $t(value, start, end, label) {
  const target = H.target(value, start, end);
  if (target === null) {
    throw $illegal(label);
  }
  return target;
}

function $tid(value, start, end, label) {
  const id = H.targetId(value, start, end);
  if (id < 0) {
    throw $illegal(label);
  }
  return id;
}

function $arity(name, required, actual) {
  return new TypeError(`Failed to execute '${name}': ${required} argument(s) required, but only ${actual} present.`);
}

function $str(value) {
  return typeof value === 'string' ? value : `${value}`;
}

function $usv(value) {
  const string = typeof value === 'string' ? value : `${value}`;
  return string.isWellFormed() ? string : string.toWellFormed();
}

function $byteString(value, context) {
  const string = $str(value);
  for (let i = 0; i < string.length; i++) {
    if (string.charCodeAt(i) > 0xff) {
      throw new TypeError(`${context} is not a valid ByteString.`);
    }
  }
  return string;
}

function $roundEven(x) {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff < 0.5) {
    return floor;
  }
  if (diff > 0.5) {
    return floor + 1;
  }
  return floor % 2 === 0 ? floor : floor + 1;
}

function $int(value, bits, signed, mode, context) {
  let x = +value;
  if (bits === 32 && mode === 0) {
    return signed ? x | 0 : x >>> 0;
  }
  let lower;
  let upper;
  if (bits === 64) {
    upper = Number.MAX_SAFE_INTEGER;
    lower = signed ? -Number.MAX_SAFE_INTEGER : 0;
  } else if (signed) {
    lower = -(2 ** (bits - 1));
    upper = 2 ** (bits - 1) - 1;
  } else {
    lower = 0;
    upper = 2 ** bits - 1;
  }
  if (x === 0) {
    x = 0;
  }
  if (mode === 1) {
    if (!Number.isFinite(x)) {
      throw new TypeError(`${context} is not a finite number.`);
    }
    x = Math.trunc(x);
    if (x < lower || x > upper) {
      throw new TypeError(`${context} is outside the accepted range of ${lower} to ${upper}.`);
    }
    return x === 0 ? 0 : x;
  }
  if (mode === 2 && !Number.isNaN(x)) {
    x = $roundEven(Math.min(Math.max(x, lower), upper));
    return x === 0 ? 0 : x;
  }
  if (!Number.isFinite(x) || x === 0) {
    return 0;
  }
  x = Math.trunc(x);
  if (bits === 64) {
    return Number(signed ? BigInt.asIntN(64, BigInt(x)) : BigInt.asUintN(64, BigInt(x)));
  }
  const modulo = 2 ** bits;
  x = ((x % modulo) + modulo) % modulo;
  return signed && x >= modulo / 2 ? x - modulo : x;
}

function $double(value, context) {
  const x = +value;
  if (!Number.isFinite(x)) {
    throw new TypeError(`${context} is not a finite floating-point value.`);
  }
  return x;
}

function $float(value, context) {
  const x = Math.fround($double(value, context));
  if (!Number.isFinite(x)) {
    throw new TypeError(`${context} is outside the range of a float.`);
  }
  return x;
}

function $isObject(value) {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function $object(value, context) {
  if (!$isObject(value)) {
    throw new TypeError(`${context} is not an object.`);
  }
  return value;
}

function $callback(value, context) {
  if (typeof value !== 'function') {
    throw new TypeError(`${context} is not a function.`);
  }
  return value;
}

function $callbackInterface(value, context) {
  if (!$isObject(value)) {
    throw new TypeError(`${context} is not an object.`);
  }
  return value;
}

function $unshared(value, context) {
  if (H.sharedView(value)) {
    throw new TypeError(`${context} is backed by a SharedArrayBuffer.`);
  }
  return value;
}

function $buffer(value, name, shared, context) {
  if (H.bufferKind(value) !== name) {
    throw new TypeError(`${context} is not of type '${name}'.`);
  }
  return shared ? value : $unshared(value, context);
}

function $bigint(value, context) {
  if (typeof value === 'number') {
    throw new TypeError(`${context} is not a BigInt.`);
  }
  return BigInt(value);
}

function $iface(value, start, end, name, context) {
  if (H.target(value, start, end) === null && !(name === 'AbortSignal' && H.isHostAbortSignal(value))) {
    throw new TypeError(`${context} is not of type '${name}'.`);
  }
  return value;
}

function $sequence(value, convert, context) {
  if (!$isObject(value)) {
    throw new TypeError(`${context} is not an iterable object.`);
  }
  const method = value[$iterator];
  if (typeof method !== 'function') {
    throw new TypeError(`${context} is not an iterable object.`);
  }
  return $fromIterable(value, method, convert, context);
}

function $fromIterable(value, method, convert, context) {
  const result = [];
  const iterator = $apply(method, value, []);
  for (;;) {
    const step = iterator.next();
    if (!$isObject(step)) {
      throw new TypeError(`${context} produced an iterator result that is not an object.`);
    }
    if (step.done) {
      return result;
    }
    $defineProperty(result, result.length, {
      value: convert(step.value, context),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
}

function $record(value, convertKey, convertValue, context) {
  if (!$isObject(value)) {
    throw new TypeError(`${context} is not an object.`);
  }
  const result = {};
  for (const key of $ownKeys(value)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (descriptor !== undefined && descriptor.enumerable) {
      result[convertKey(key, context)] = convertValue(value[key], context);
    }
  }
  return result;
}

function $array(value) {
  return $isArray(value) && $getPrototypeOf(value) === $ArrayPrototype ? value : Array.from(value);
}

const $frozenCopies = new WeakMap();

function $frozen(value) {
  if (!Object.isFrozen(value)) {
    return $freeze(Array.from(value));
  }
  if ($getPrototypeOf(value) === $ArrayPrototype) {
    return value;
  }
  let copy = $frozenCopies.get(value);
  if (copy === undefined) {
    copy = $freeze(Array.from(value));
    $frozenCopies.set(value, copy);
  }
  return copy;
}

function $dictionaryBase(value, context) {
  if (value !== undefined && value !== null && !$isObject(value)) {
    throw new TypeError(`${context} is not an object.`);
  }
}

const $MISS = Symbol('miss');

function $isArrayIndex(key) {
  if (typeof key !== 'string' || key.length === 0) {
    return false;
  }
  const first = key.charCodeAt(0);
  if (first < 48 || first > 57) {
    return false;
  }
  const index = Number(key);
  return index >>> 0 === index && index !== 4294967295 && `${index}` === key;
}

function $legacyHandler(spec) {
  let clean = spec.hasUnforgeable !== true;
  const shadowed = (target, key) => {
    if ($hasOwn(target, key)) {
      return true;
    }
    if (!spec.overrideBuiltins) {
      for (let proto = $getPrototypeOf(target); proto !== null; proto = $getPrototypeOf(proto)) {
        if ($hasOwn(proto, key)) {
          return true;
        }
      }
    }
    return false;
  };
  const hasName = spec.hasName ?? ((target, key) => spec.names(target).includes(key));
  const visible = (target, key) =>
    typeof key === 'string' && spec.names !== undefined && !shadowed(target, key) && hasName(target, key);
  const own = (target, key, ignoreNamed) => {
    if (spec.length !== undefined && $isArrayIndex(key)) {
      const index = Number(key);
      if (index < spec.length(target)) {
        return {
          value: spec.item(target, index),
          writable: spec.setItem !== undefined,
          enumerable: true,
          configurable: true,
        };
      }
      if (spec.namedOnly !== true) {
        return undefined;
      }
    }
    if (!ignoreNamed && visible(target, key)) {
      return {
        value: spec.named(target, key),
        writable: spec.setNamed !== undefined,
        enumerable: !spec.unenumerableNamed,
        configurable: true,
      };
    }
    return Reflect.getOwnPropertyDescriptor(target, key);
  };
  const indexedGet =
    spec.names === undefined
      ? (target, key, receiver) => {
          if (typeof key === 'string' && key.length > 0) {
            const first = key.charCodeAt(0);
            if (first >= 48 && first <= 57) {
              let position = -1;
              if (key.length === 1) {
                position = first - 48;
              } else if (key.length === 2) {
                if (first >= 49) {
                  const second = key.charCodeAt(1);
                  if (second >= 48 && second <= 57) {
                    position = (first - 48) * 10 + (second - 48);
                  }
                }
              } else {
                const parsed = Number(key);
                if (parsed >>> 0 === parsed && parsed !== 4294967295 && `${parsed}` === key) {
                  position = parsed;
                }
              }
              if (position >= 0) {
                if (spec.at !== undefined) {
                  const value = spec.at(R, target, position, $MISS);
                  if (value !== $MISS) {
                    return value;
                  }
                } else if (position < spec.length(target)) {
                  return spec.item(target, position);
                }
                const proto = $getPrototypeOf(target);
                return proto === null ? undefined : Reflect.get(proto, key, receiver);
              }
            }
            if (
              spec.fastGet !== undefined &&
              (spec.protoState === undefined || spec.protoState.clean) &&
              receiver === H.proxyOf(target) &&
              (clean || (!$hasOwn(target, key) && $getPrototypeOf(target) === spec.proto))
            ) {
              const value = spec.fastGet(R, target, key, $MISS);
              if (value !== $MISS) {
                return value;
              }
            }
          }
          return H.reflectGetProxy(target, key, receiver);
        }
      : undefined;
  const namedGet =
    spec.names !== undefined && spec.length === undefined && !spec.overrideBuiltins
      ? (target, key, receiver) => {
          const value = Reflect.get(target, key, receiver);
          if (value !== undefined || key in target) {
            return value;
          }
          if (typeof key === 'string' && hasName(target, key)) {
            return spec.named(target, key);
          }
          return undefined;
        }
      : undefined;
  return {
    getOwnPropertyDescriptor(target, key) {
      return own(target, key, false);
    },
    has(target, key) {
      return own(target, key, false) !== undefined || Reflect.has($getPrototypeOf(target) ?? {}, key);
    },
    get:
      indexedGet ??
      namedGet ??
      ((target, key, receiver) => {
        const index = $isArrayIndex(key);
        if (index && spec.length !== undefined) {
          const position = Number(key);
          if (spec.at !== undefined) {
            const value = spec.at(R, target, position, $MISS);
            if (value !== $MISS) {
              return value;
            }
          } else if (position < spec.length(target)) {
            return spec.item(target, position);
          }
          if (spec.namedOnly !== true) {
            const proto = $getPrototypeOf(target);
            return proto === null ? undefined : Reflect.get(proto, key, receiver);
          }
        }
        if (spec.names === undefined && !index) {
          return Reflect.get(target, key, receiver);
        }
        const descriptor = own(target, key, false);
        if (descriptor === undefined) {
          const proto = $getPrototypeOf(target);
          return proto === null ? undefined : Reflect.get(proto, key, receiver);
        }
        if ($hasOwn(descriptor, 'value')) {
          return descriptor.value;
        }
        return descriptor.get === undefined ? undefined : $apply(descriptor.get, receiver, []);
      }),
    set(target, key, value, receiver) {
      if (
        spec.setItem === undefined &&
        spec.setNamed === undefined &&
        spec.names === undefined &&
        typeof key === 'string'
      ) {
        if (
          spec.fastSet !== undefined &&
          receiver === H.proxyOf(target) &&
          (clean || (!$hasOwn(target, key) && $getPrototypeOf(target) === spec.proto)) &&
          spec.fastSet(R, target, key, value)
        ) {
          return true;
        }
        if (!(spec.length !== undefined && $isArrayIndex(key))) {
          clean = false;
          return Reflect.set(target, key, value, receiver);
        }
      }
      if (receiver === H.proxyOf(target)) {
        if (spec.setItem !== undefined && $isArrayIndex(key)) {
          spec.setItem(target, Number(key), value);
          return true;
        }
        if (spec.setNamed !== undefined && typeof key === 'string') {
          spec.setNamed(target, key, value);
          return true;
        }
      }
      const descriptor = own(target, key, true);
      if (descriptor === undefined) {
        const proto = $getPrototypeOf(target);
        if (proto !== null) {
          return Reflect.set(proto, key, value, receiver);
        }
      } else if ($hasOwn(descriptor, 'value')) {
        if (!descriptor.writable || !$isObject(receiver)) {
          return false;
        }
        const existing = Reflect.getOwnPropertyDescriptor(receiver, key);
        if (existing !== undefined) {
          if (existing.get !== undefined || existing.set !== undefined || !existing.writable) {
            return false;
          }
          clean = false;
          return Reflect.defineProperty(receiver, key, { value });
        }
        clean = false;
        return Reflect.defineProperty(receiver, key, { value, writable: true, enumerable: true, configurable: true });
      } else if (descriptor.set !== undefined) {
        $apply(descriptor.set, receiver, [value]);
        return true;
      } else {
        return false;
      }
      clean = false;
      return Reflect.defineProperty(receiver, key, { value, writable: true, enumerable: true, configurable: true });
    },
    defineProperty(target, key, descriptor) {
      if (spec.length !== undefined && $isArrayIndex(key)) {
        if (spec.setItem === undefined || !$hasOwn(descriptor, 'value')) {
          return false;
        }
        spec.setItem(target, Number(key), descriptor.value);
        return true;
      }
      if (
        typeof key === 'string' &&
        spec.names !== undefined &&
        spec.unforgeable?.includes(key) !== true &&
        (spec.overrideBuiltins || !$hasOwn(target, key))
      ) {
        if (spec.setNamed !== undefined) {
          if (!$hasOwn(descriptor, 'value') && !$hasOwn(descriptor, 'writable')) {
            return false;
          }
          spec.setNamed(target, key, descriptor.value);
          return true;
        }
        if (hasName(target, key)) {
          return false;
        }
      }
      clean = false;
      return Reflect.defineProperty(target, key, descriptor);
    },
    deleteProperty(target, key) {
      if (spec.length !== undefined && $isArrayIndex(key)) {
        return Number(key) >= spec.length(target);
      }
      if (visible(target, key)) {
        if (spec.deleteNamed === undefined) {
          return false;
        }
        spec.deleteNamed(target, key);
        return true;
      }
      return Reflect.deleteProperty(target, key);
    },
    ownKeys(target) {
      const keys = new Set();
      if (spec.length !== undefined) {
        const length = spec.length(target);
        for (let i = 0; i < length; i++) {
          keys.add(`${i}`);
        }
      }
      if (spec.names !== undefined) {
        for (const name of spec.names(target)) {
          if (!shadowed(target, name)) {
            keys.add(name);
          }
        }
      }
      for (const key of $ownKeys(target)) {
        keys.add(key);
      }
      return Array.from(keys);
    },
    setPrototypeOf(target, proto) {
      clean = false;
      return Reflect.setPrototypeOf(target, proto);
    },
    preventExtensions() {
      return false;
    },
  };
}

function $pairIterator(name, pairs) {
  const state = new WeakMap();
  const prototype = $create($IteratorPrototype);
  $method(
    prototype,
    'next',
    {
      next() {
        const current = state.get(this);
        if (current === undefined) {
          throw new TypeError(`next called on an object that is not a ${name} iterator.`);
        }
        const list = (current.list ??= pairs(current.target));
        if (current.index >= list.length) {
          return { value: undefined, done: true };
        }
        const [key, value] = list[current.index++];
        return {
          value: current.kind === 0 ? key : current.kind === 1 ? value : [key, value],
          done: false,
        };
      },
    }.next,
  );
  $defineProperty(prototype, $toStringTag, { value: `${name} Iterator`, configurable: true });
  return (target, kind) => {
    const iterator = $create(prototype);
    state.set(iterator, { target, kind, index: 0, list: undefined });
    return iterator;
  };
}
