import { IFACE } from '../generated/ids';
import { domException, typeError } from '../errors';
import { StateImpl } from '../objects';
import { type Platform, create, proxyOf } from '../platform';
import { serializableInterfaces } from '../structured-clone';
import { ABSOLUTE_LENGTHS, ANGLES, parseDimension, parseNumber } from './units';
import type { AnyConstructor } from '../types/common';
import type { MatrixInit, MatrixState, PointState } from '../types/graphics';
import type { Realm } from '../types/realm';

class MatrixImpl extends StateImpl<MatrixState> {}
class PointImpl extends StateImpl<PointState> {}

const NAMES = [
  'm11',
  'm12',
  'm13',
  'm14',
  'm21',
  'm22',
  'm23',
  'm24',
  'm31',
  'm32',
  'm33',
  'm34',
  'm41',
  'm42',
  'm43',
  'm44',
];
const THREE_D = [2, 3, 6, 7, 8, 9, 11, 14];

const identity = (): number[] => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export const from2D = (a: number, b: number, c: number, d: number, e: number, f: number): number[] => [
  a,
  b,
  0,
  0,
  c,
  d,
  0,
  0,
  0,
  0,
  1,
  0,
  e,
  f,
  0,
  1,
];

export const multiply = (left: number[], right: number[]): number[] => {
  const out = Array.from<number>({ length: 16 });
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        sum += left[k * 4 + row] * right[column * 4 + k];
      }
      out[column * 4 + row] = sum;
    }
  }
  return out;
};

export const invert = (m: number[]): number[] | null => {
  const inv = Array.from<number>({ length: 16 });
  inv[0] =
    m[5] * m[10] * m[15] -
    m[5] * m[11] * m[14] -
    m[9] * m[6] * m[15] +
    m[9] * m[7] * m[14] +
    m[13] * m[6] * m[11] -
    m[13] * m[7] * m[10];
  inv[4] =
    -m[4] * m[10] * m[15] +
    m[4] * m[11] * m[14] +
    m[8] * m[6] * m[15] -
    m[8] * m[7] * m[14] -
    m[12] * m[6] * m[11] +
    m[12] * m[7] * m[10];
  inv[8] =
    m[4] * m[9] * m[15] -
    m[4] * m[11] * m[13] -
    m[8] * m[5] * m[15] +
    m[8] * m[7] * m[13] +
    m[12] * m[5] * m[11] -
    m[12] * m[7] * m[9];
  inv[12] =
    -m[4] * m[9] * m[14] +
    m[4] * m[10] * m[13] +
    m[8] * m[5] * m[14] -
    m[8] * m[6] * m[13] -
    m[12] * m[5] * m[10] +
    m[12] * m[6] * m[9];
  inv[1] =
    -m[1] * m[10] * m[15] +
    m[1] * m[11] * m[14] +
    m[9] * m[2] * m[15] -
    m[9] * m[3] * m[14] -
    m[13] * m[2] * m[11] +
    m[13] * m[3] * m[10];
  inv[5] =
    m[0] * m[10] * m[15] -
    m[0] * m[11] * m[14] -
    m[8] * m[2] * m[15] +
    m[8] * m[3] * m[14] +
    m[12] * m[2] * m[11] -
    m[12] * m[3] * m[10];
  inv[9] =
    -m[0] * m[9] * m[15] +
    m[0] * m[11] * m[13] +
    m[8] * m[1] * m[15] -
    m[8] * m[3] * m[13] -
    m[12] * m[1] * m[11] +
    m[12] * m[3] * m[9];
  inv[13] =
    m[0] * m[9] * m[14] -
    m[0] * m[10] * m[13] -
    m[8] * m[1] * m[14] +
    m[8] * m[2] * m[13] +
    m[12] * m[1] * m[10] -
    m[12] * m[2] * m[9];
  inv[2] =
    m[1] * m[6] * m[15] -
    m[1] * m[7] * m[14] -
    m[5] * m[2] * m[15] +
    m[5] * m[3] * m[14] +
    m[13] * m[2] * m[7] -
    m[13] * m[3] * m[6];
  inv[6] =
    -m[0] * m[6] * m[15] +
    m[0] * m[7] * m[14] +
    m[4] * m[2] * m[15] -
    m[4] * m[3] * m[14] -
    m[12] * m[2] * m[7] +
    m[12] * m[3] * m[6];
  inv[10] =
    m[0] * m[5] * m[15] -
    m[0] * m[7] * m[13] -
    m[4] * m[1] * m[15] +
    m[4] * m[3] * m[13] +
    m[12] * m[1] * m[7] -
    m[12] * m[3] * m[5];
  inv[14] =
    -m[0] * m[5] * m[14] +
    m[0] * m[6] * m[13] +
    m[4] * m[1] * m[14] -
    m[4] * m[2] * m[13] -
    m[12] * m[1] * m[6] +
    m[12] * m[2] * m[5];
  inv[3] =
    -m[1] * m[6] * m[11] +
    m[1] * m[7] * m[10] +
    m[5] * m[2] * m[11] -
    m[5] * m[3] * m[10] -
    m[9] * m[2] * m[7] +
    m[9] * m[3] * m[6];
  inv[7] =
    m[0] * m[6] * m[11] -
    m[0] * m[7] * m[10] -
    m[4] * m[2] * m[11] +
    m[4] * m[3] * m[10] +
    m[8] * m[2] * m[7] -
    m[8] * m[3] * m[6];
  inv[11] =
    -m[0] * m[5] * m[11] +
    m[0] * m[7] * m[9] +
    m[4] * m[1] * m[11] -
    m[4] * m[3] * m[9] -
    m[8] * m[1] * m[7] +
    m[8] * m[3] * m[5];
  inv[15] =
    m[0] * m[5] * m[10] -
    m[0] * m[6] * m[9] -
    m[4] * m[1] * m[10] +
    m[4] * m[2] * m[9] +
    m[8] * m[1] * m[6] -
    m[8] * m[2] * m[5];
  const determinant = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
  if (determinant === 0 || !Number.isFinite(determinant)) {
    return null;
  }
  return inv.map((value) => value / determinant);
};

const radians = (degrees: number): number => (degrees * Math.PI) / 180;

export const translation = (x: number, y: number, z: number): number[] => {
  const m = identity();
  m[12] = x;
  m[13] = y;
  m[14] = z;
  return m;
};

export const rectCorners = (x: number, y: number, width: number, height: number): [number, number][] => [
  [x, y],
  [x + width, y],
  [x + width, y + height],
  [x, y + height],
];

export const pointBounds = (points: [number, number][]): { x: number; y: number; width: number; height: number } => {
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return { x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
};

const scaling = (x: number, y: number, z: number): number[] => {
  const m = identity();
  m[0] = x;
  m[5] = y;
  m[10] = z;
  return m;
};

const axisRotation = (x: number, y: number, z: number, degrees: number): number[] => {
  const length = Math.hypot(x, y, z);
  if (length === 0) {
    return identity();
  }
  const [u, v, w] = [x / length, y / length, z / length];
  const angle = radians(degrees);
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  const t = 1 - cos;
  return [
    t * u * u + cos,
    t * u * v + sin * w,
    t * u * w - sin * v,
    0,
    t * u * v - sin * w,
    t * v * v + cos,
    t * v * w + sin * u,
    0,
    t * u * w + sin * v,
    t * v * w - sin * u,
    t * w * w + cos,
    0,
    0,
    0,
    0,
    1,
  ];
};

const skew = (x: number, y: number): number[] => {
  const m = identity();
  m[4] = Math.tan(radians(x));
  m[1] = Math.tan(radians(y));
  return m;
};

const sameValueZero = (a: number, b: number): boolean => a === b || (Number.isNaN(a) && Number.isNaN(b));

export const fixup2D = (R: Realm, init: MatrixInit): MatrixInit => {
  const pairs: [keyof MatrixInit, keyof MatrixInit, number][] = [
    ['a', 'm11', 1],
    ['b', 'm12', 0],
    ['c', 'm21', 0],
    ['d', 'm22', 1],
    ['e', 'm41', 0],
    ['f', 'm42', 0],
  ];
  const result: MatrixInit = { ...init };
  for (const [short, long, fallback] of pairs) {
    const shortValue = init[short] as number | undefined;
    const longValue = init[long] as number | undefined;
    if (shortValue !== undefined && longValue !== undefined && !sameValueZero(shortValue, longValue)) {
      throw typeError(R, `The ${short} and ${long} members must be equal.`);
    }
    (result as Record<string, number>)[long] = longValue ?? shortValue ?? fallback;
  }
  return result;
};

export const fixup = (R: Realm, init: MatrixInit): MatrixInit => {
  const result = fixup2D(R, init);
  const flat =
    (result.m13 ?? 0) === 0 &&
    (result.m14 ?? 0) === 0 &&
    (result.m23 ?? 0) === 0 &&
    (result.m24 ?? 0) === 0 &&
    (result.m31 ?? 0) === 0 &&
    (result.m32 ?? 0) === 0 &&
    (result.m34 ?? 0) === 0 &&
    (result.m43 ?? 0) === 0 &&
    (result.m33 ?? 1) === 1 &&
    (result.m44 ?? 1) === 1;
  if (result.is2D === true && !flat) {
    throw typeError(R, 'A 2D matrix cannot have 3D components.');
  }
  if (result.is2D === undefined) {
    result.is2D = flat;
  }
  return result;
};

export const initValues = (init: MatrixInit): MatrixState => {
  const defaults = identity();
  return {
    m: NAMES.map((name, index) => (init as Record<string, number | undefined>)[name] ?? defaults[index]),
    is2D: init.is2D ?? true,
  };
};

const NUMBER = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z]*)$/i;

const isCalc = (part: string): boolean => /^calc\(/i.test(part);

const dimension = (part: string, units: Record<string, number>): number | null => {
  if (isCalc(part)) {
    return parseDimension(part, units);
  }
  const found = NUMBER.exec(part);
  if (found === null) {
    return null;
  }
  const value = Number(found[1]);
  const scale = found[2] === '' ? (value === 0 ? 1 : undefined) : units[found[2].toLowerCase()];
  return scale === undefined ? null : value * scale;
};

const parseTransformList = (R: Realm, text: string): MatrixState => {
  const source = text.trim();
  if (source === '' || source.toLowerCase() === 'none') {
    return { m: identity(), is2D: true };
  }
  let m = identity();
  let is2D = true;
  const pattern = /\s*([a-zA-Z0-9]+)\(/y;
  let index = 0;
  const fail = (): Error => domException(R, 'SyntaxError', `Failed to parse '${text}' as a transform list.`);
  while (index < source.length) {
    pattern.lastIndex = index;
    const match = pattern.exec(source);
    if (match === null) {
      throw fail();
    }
    let end = pattern.lastIndex;
    for (let depth = 1; depth > 0; end++) {
      if (end === source.length) {
        throw fail();
      }
      depth += source[end] === '(' ? 1 : source[end] === ')' ? -1 : 0;
    }
    const name = match[1].toLowerCase();
    const parts = source
      .slice(pattern.lastIndex, end - 1)
      .split(',')
      .map((part) => part.trim());
    index = end;
    const checked = (value: number | null): number => {
      if (value === null) {
        throw fail();
      }
      return value;
    };
    const length = (part: string): number => checked(dimension(part, ABSOLUTE_LENGTHS));
    const angle = (part: string): number => checked(dimension(part, ANGLES));
    const number = (part: string): number => {
      if (isCalc(part)) {
        return checked(parseNumber(part));
      }
      const found = NUMBER.exec(part);
      return checked(found !== null && found[2] === '' ? Number(found[1]) : null);
    };
    const count = (min: number, max = min): void => {
      if (parts.length < min || parts.length > max) {
        throw fail();
      }
    };
    let step: number[];
    switch (name) {
      case 'matrix':
        count(6);
        step = from2D(...(parts.map(number) as [number, number, number, number, number, number]));
        break;
      case 'matrix3d':
        count(16);
        step = parts.map(number);
        is2D = false;
        break;
      case 'translate':
        count(1, 2);
        step = translation(length(parts[0]), parts[1] === undefined ? 0 : length(parts[1]), 0);
        break;
      case 'translatex':
        count(1);
        step = translation(length(parts[0]), 0, 0);
        break;
      case 'translatey':
        count(1);
        step = translation(0, length(parts[0]), 0);
        break;
      case 'translatez':
        count(1);
        step = translation(0, 0, length(parts[0]));
        is2D = false;
        break;
      case 'translate3d':
        count(3);
        step = translation(length(parts[0]), length(parts[1]), length(parts[2]));
        is2D = false;
        break;
      case 'scale':
        count(1, 2);
        step = scaling(number(parts[0]), number(parts[1] ?? parts[0]), 1);
        break;
      case 'scalex':
        count(1);
        step = scaling(number(parts[0]), 1, 1);
        break;
      case 'scaley':
        count(1);
        step = scaling(1, number(parts[0]), 1);
        break;
      case 'scalez':
        count(1);
        step = scaling(1, 1, number(parts[0]));
        is2D = false;
        break;
      case 'scale3d':
        count(3);
        step = scaling(number(parts[0]), number(parts[1]), number(parts[2]));
        is2D = false;
        break;
      case 'rotate':
      case 'rotatez':
        count(1);
        step = axisRotation(0, 0, 1, angle(parts[0]));
        is2D &&= name === 'rotate';
        break;
      case 'rotatex':
        count(1);
        step = axisRotation(1, 0, 0, angle(parts[0]));
        is2D = false;
        break;
      case 'rotatey':
        count(1);
        step = axisRotation(0, 1, 0, angle(parts[0]));
        is2D = false;
        break;
      case 'rotate3d':
        count(4);
        step = axisRotation(number(parts[0]), number(parts[1]), number(parts[2]), angle(parts[3]));
        is2D = false;
        break;
      case 'skew':
        count(1, 2);
        step = skew(angle(parts[0]), parts[1] === undefined ? 0 : angle(parts[1]));
        break;
      case 'skewx':
        count(1);
        step = skew(angle(parts[0]), 0);
        break;
      case 'skewy':
        count(1);
        step = skew(0, angle(parts[0]));
        break;
      case 'perspective': {
        count(1);
        step = identity();
        const distance = parts[0] === 'none' ? 0 : length(parts[0]);
        if (distance !== 0) {
          step[11] = -1 / distance;
        }
        is2D = false;
        break;
      }
      default:
        throw fail();
    }
    m = multiply(m, step);
  }
  return { m, is2D };
};

const matrixState = (self: Platform): MatrixState => StateImpl.state(self as MatrixImpl);

export const createMatrix = (R: Realm, state: MatrixState, readOnly = false): object =>
  create(R, readOnly ? IFACE.DOMMatrixReadOnly : IFACE.DOMMatrix, MatrixImpl, [state]);

const construct = (R: Realm, readOnly: boolean, newTarget: AnyConstructor, init: unknown): object => {
  let state: MatrixState;
  if (init === undefined) {
    state = { m: identity(), is2D: true };
  } else if (typeof init === 'string') {
    if (R.window === undefined) {
      throw typeError(R, 'Transform strings are only supported in window contexts.');
    }
    state = parseTransformList(R, init);
  } else {
    const values = init as number[];
    if (values.length === 6) {
      state = { m: from2D(values[0], values[1], values[2], values[3], values[4], values[5]), is2D: true };
    } else if (values.length === 16) {
      state = { m: [...values], is2D: false };
    } else {
      throw typeError(R, 'The sequence must contain 6 or 16 numbers.');
    }
  }
  return create(R, readOnly ? IFACE.DOMMatrixReadOnly : IFACE.DOMMatrix, MatrixImpl, [state], newTarget);
};

const fromArray = (R: Realm, readOnly: boolean, array: Float32Array | Float64Array): object => {
  if (array.length === 6) {
    return createMatrix(
      R,
      { m: from2D(array[0], array[1], array[2], array[3], array[4], array[5]), is2D: true },
      readOnly,
    );
  }
  if (array.length === 16) {
    return createMatrix(R, { m: Array.from(array), is2D: false }, readOnly);
  }
  throw typeError(R, 'The array must contain 6 or 16 numbers.');
};

const serializeNumber = (R: Realm, value: number): string => {
  if (!Number.isFinite(value)) {
    throw domException(R, 'InvalidStateError', 'The matrix contains non-finite values.');
  }
  return String(value);
};

const applyInPlace = (state: MatrixState, step: number[], post = true): void => {
  state.m = post ? multiply(state.m, step) : multiply(step, state.m);
};

const operations = {
  translate(state: MatrixState, x = 0, y = 0, z = 0): void {
    applyInPlace(state, translation(x, y, z));
    if (z !== 0) {
      state.is2D = false;
    }
  },
  scale(state: MatrixState, sx = 1, sy?: number, sz = 1, ox = 0, oy = 0, oz = 0): void {
    const y = sy ?? sx;
    applyInPlace(state, translation(ox, oy, oz));
    applyInPlace(state, scaling(sx, y, sz));
    applyInPlace(state, translation(-ox, -oy, -oz));
    if (sz !== 1 || oz !== 0) {
      state.is2D = false;
    }
  },
  scale3d(state: MatrixState, scale = 1, ox = 0, oy = 0, oz = 0): void {
    applyInPlace(state, translation(ox, oy, oz));
    applyInPlace(state, scaling(scale, scale, scale));
    applyInPlace(state, translation(-ox, -oy, -oz));
    if (scale !== 1) {
      state.is2D = false;
    }
  },
  rotate(state: MatrixState, x = 0, y?: number, z?: number): void {
    let [rx, ry, rz] = [x, y, z];
    if (ry === undefined && rz === undefined) {
      rz = rx;
      rx = 0;
      ry = 0;
    }
    ry ??= 0;
    rz ??= 0;
    if (rx !== 0 || ry !== 0) {
      state.is2D = false;
    }
    applyInPlace(state, axisRotation(0, 0, 1, rz));
    applyInPlace(state, axisRotation(0, 1, 0, ry));
    applyInPlace(state, axisRotation(1, 0, 0, rx));
  },
  rotateFromVector(state: MatrixState, x = 0, y = 0): void {
    const angle = x === 0 && y === 0 ? 0 : (Math.atan2(y, x) * 180) / Math.PI;
    applyInPlace(state, axisRotation(0, 0, 1, angle));
  },
  rotateAxisAngle(state: MatrixState, x = 0, y = 0, z = 0, angle = 0): void {
    applyInPlace(state, axisRotation(x, y, z, angle));
    if (x !== 0 || y !== 0) {
      state.is2D = false;
    }
  },
  skewX(state: MatrixState, angle = 0): void {
    applyInPlace(state, skew(angle, 0));
  },
  skewY(state: MatrixState, angle = 0): void {
    applyInPlace(state, skew(0, angle));
  },
  multiply(R: Realm, state: MatrixState, other: MatrixInit, post = true): void {
    const values = initValues(fixup(R, other));
    applyInPlace(state, values.m, post);
    state.is2D &&= values.is2D;
  },
  invert(state: MatrixState): void {
    const inverse = invert(state.m);
    if (inverse === null) {
      state.m = state.m.map(() => Number.NaN);
      state.is2D = false;
    } else {
      state.m = inverse;
    }
  },
};

const copy = (self: Platform): MatrixState => {
  const state = matrixState(self);
  return { m: [...state.m], is2D: state.is2D };
};

const derived = (R: Realm, self: Platform, change: (state: MatrixState) => void): object => {
  const state = copy(self);
  change(state);
  return createMatrix(R, state);
};

const readOnlyAccessors: Record<string, (R: Realm, self: Platform) => unknown> = {};
for (const [index, name] of NAMES.entries()) {
  readOnlyAccessors[`get_${name}`] = (_: Realm, self: Platform) => matrixState(self).m[index];
}
for (const [name, index] of [
  ['a', 0],
  ['b', 1],
  ['c', 4],
  ['d', 5],
  ['e', 12],
  ['f', 13],
] as const) {
  readOnlyAccessors[`get_${name}`] = (_: Realm, self: Platform) => matrixState(self).m[index];
}

const DOMMatrixReadOnly = {
  construct: (R: Realm, newTarget: AnyConstructor, init: unknown) => construct(R, true, newTarget, init),
  static_fromMatrix: (R: Realm, other: MatrixInit) => createMatrix(R, initValues(fixup(R, other)), true),
  static_fromFloat32Array: (R: Realm, array: Float32Array) => fromArray(R, true, array),
  static_fromFloat64Array: (R: Realm, array: Float64Array) => fromArray(R, true, array),
  ...readOnlyAccessors,
  get_is2D: (_: Realm, self: Platform) => matrixState(self).is2D,
  get_isIdentity: (_: Realm, self: Platform) => {
    const reference = identity();
    return matrixState(self).m.every((value, index) => value === reference[index]);
  },
  translate: (R: Realm, self: Platform, x?: number, y?: number, z?: number) =>
    derived(R, self, (state) => operations.translate(state, x, y, z)),
  scale: (R: Realm, self: Platform, ...args: (number | undefined)[]) =>
    derived(R, self, (state) => operations.scale(state, ...(args as number[]))),
  scaleNonUniform: (R: Realm, self: Platform, x = 1, y = 1) =>
    derived(R, self, (state) => operations.scale(state, x, y, 1, 0, 0, 0)),
  scale3d: (R: Realm, self: Platform, ...args: (number | undefined)[]) =>
    derived(R, self, (state) => operations.scale3d(state, ...(args as number[]))),
  rotate: (R: Realm, self: Platform, x?: number, y?: number, z?: number) =>
    derived(R, self, (state) => operations.rotate(state, x, y, z)),
  rotateFromVector: (R: Realm, self: Platform, x?: number, y?: number) =>
    derived(R, self, (state) => operations.rotateFromVector(state, x, y)),
  rotateAxisAngle: (R: Realm, self: Platform, x?: number, y?: number, z?: number, angle?: number) =>
    derived(R, self, (state) => operations.rotateAxisAngle(state, x, y, z, angle)),
  skewX: (R: Realm, self: Platform, angle?: number) => derived(R, self, (state) => operations.skewX(state, angle)),
  skewY: (R: Realm, self: Platform, angle?: number) => derived(R, self, (state) => operations.skewY(state, angle)),
  multiply: (R: Realm, self: Platform, other: MatrixInit) =>
    derived(R, self, (state) => operations.multiply(R, state, other)),
  flipX: (R: Realm, self: Platform) => derived(R, self, (state) => applyInPlace(state, scaling(-1, 1, 1))),
  flipY: (R: Realm, self: Platform) => derived(R, self, (state) => applyInPlace(state, scaling(1, -1, 1))),
  inverse: (R: Realm, self: Platform) => derived(R, self, (state) => operations.invert(state)),
  transformPoint(R: Realm, self: Platform, point: Partial<PointState> = {}): object {
    const { m } = matrixState(self);
    const x = point.x ?? 0;
    const y = point.y ?? 0;
    const z = point.z ?? 0;
    const w = point.w ?? 1;
    return createPoint(R, {
      x: m[0] * x + m[4] * y + m[8] * z + m[12] * w,
      y: m[1] * x + m[5] * y + m[9] * z + m[13] * w,
      z: m[2] * x + m[6] * y + m[10] * z + m[14] * w,
      w: m[3] * x + m[7] * y + m[11] * z + m[15] * w,
    });
  },
  toFloat32Array: (R: Realm, self: Platform) => new R.intrinsics.Float32Array(matrixState(self).m),
  toFloat64Array: (R: Realm, self: Platform) => new R.intrinsics.Float64Array(matrixState(self).m),
  toString(R: Realm, self: Platform): string {
    const { m, is2D } = matrixState(self);
    const values = is2D ? [m[0], m[1], m[4], m[5], m[12], m[13]] : m;
    return `${is2D ? 'matrix' : 'matrix3d'}(${values.map((value) => serializeNumber(R, value)).join(', ')})`;
  },
};

const mutableAccessors: Record<string, (R: Realm, self: Platform, value: number) => void> = {};
for (const [index, name] of NAMES.entries()) {
  mutableAccessors[`set_${name}`] = (_: Realm, self: Platform, value: number) => {
    const state = matrixState(self);
    state.m[index] = value;
    if (THREE_D.includes(index) ? value !== 0 : (index === 10 || index === 15) && value !== 1) {
      state.is2D = false;
    }
  };
}
for (const [name, index] of [
  ['a', 0],
  ['b', 1],
  ['c', 4],
  ['d', 5],
  ['e', 12],
  ['f', 13],
] as const) {
  mutableAccessors[`set_${name}`] = (_: Realm, self: Platform, value: number) => {
    matrixState(self).m[index] = value;
  };
}

const DOMMatrix = {
  construct: (R: Realm, newTarget: AnyConstructor, init: unknown) => construct(R, false, newTarget, init),
  static_fromMatrix: (R: Realm, other: MatrixInit) => createMatrix(R, initValues(fixup(R, other))),
  static_fromFloat32Array: (R: Realm, array: Float32Array) => fromArray(R, false, array),
  static_fromFloat64Array: (R: Realm, array: Float64Array) => fromArray(R, false, array),
  ...mutableAccessors,
  multiplySelf(R: Realm, self: Platform, other: MatrixInit): object {
    operations.multiply(R, matrixState(self), other);
    return proxyOf(self);
  },
  preMultiplySelf(R: Realm, self: Platform, other: MatrixInit): object {
    operations.multiply(R, matrixState(self), other, false);
    return proxyOf(self);
  },
  translateSelf(_: Realm, self: Platform, x?: number, y?: number, z?: number): object {
    operations.translate(matrixState(self), x, y, z);
    return proxyOf(self);
  },
  scaleSelf(_: Realm, self: Platform, ...args: (number | undefined)[]): object {
    operations.scale(matrixState(self), ...(args as number[]));
    return proxyOf(self);
  },
  scale3dSelf(_: Realm, self: Platform, ...args: (number | undefined)[]): object {
    operations.scale3d(matrixState(self), ...(args as number[]));
    return proxyOf(self);
  },
  rotateSelf(_: Realm, self: Platform, x?: number, y?: number, z?: number): object {
    operations.rotate(matrixState(self), x, y, z);
    return proxyOf(self);
  },
  rotateFromVectorSelf(_: Realm, self: Platform, x?: number, y?: number): object {
    operations.rotateFromVector(matrixState(self), x, y);
    return proxyOf(self);
  },
  rotateAxisAngleSelf(_: Realm, self: Platform, x?: number, y?: number, z?: number, angle?: number): object {
    operations.rotateAxisAngle(matrixState(self), x, y, z, angle);
    return proxyOf(self);
  },
  skewXSelf(_: Realm, self: Platform, angle?: number): object {
    operations.skewX(matrixState(self), angle);
    return proxyOf(self);
  },
  skewYSelf(_: Realm, self: Platform, angle?: number): object {
    operations.skewY(matrixState(self), angle);
    return proxyOf(self);
  },
  invertSelf(_: Realm, self: Platform): object {
    operations.invert(matrixState(self));
    return proxyOf(self);
  },
  setMatrixValue(R: Realm, self: Platform, text: string): object {
    const parsed = parseTransformList(R, text);
    const state = matrixState(self);
    state.m = parsed.m;
    state.is2D = parsed.is2D;
    return proxyOf(self);
  },
};

const pointState = (self: Platform): PointState => StateImpl.state(self as PointImpl);

export const pointValues = (value: object): PointState => pointState(value as Platform);

export const createPoint = (R: Realm, state: PointState, readOnly = false): object =>
  create(R, readOnly ? IFACE.DOMPointReadOnly : IFACE.DOMPoint, PointImpl, [state]);

for (const readOnly of [true, false]) {
  serializableInterfaces.set(readOnly ? IFACE.DOMPointReadOnly : IFACE.DOMPoint, {
    serialize: (_: Realm, value: Platform) => ({ ...pointState(value) }),
    deserialize: (R: Realm, data: unknown) => createPoint(R, { ...(data as PointState) }, readOnly),
  });
  serializableInterfaces.set(readOnly ? IFACE.DOMMatrixReadOnly : IFACE.DOMMatrix, {
    serialize: (_: Realm, value: Platform) => ({ m: [...matrixState(value).m], is2D: matrixState(value).is2D }),
    deserialize: (R: Realm, data: unknown) => createMatrix(R, data as MatrixState, readOnly),
  });
}

const pointConstructor =
  (readOnly: boolean) =>
  (R: Realm, newTarget: AnyConstructor, x = 0, y = 0, z = 0, w = 1): object =>
    create(R, readOnly ? IFACE.DOMPointReadOnly : IFACE.DOMPoint, PointImpl, [{ x, y, z, w }], newTarget);

const pointFrom =
  (readOnly: boolean) =>
  (R: Realm, other: Partial<PointState> = {}): object =>
    createPoint(R, { x: other.x ?? 0, y: other.y ?? 0, z: other.z ?? 0, w: other.w ?? 1 }, readOnly);

const DOMPointReadOnly = {
  construct: pointConstructor(true),
  static_fromPoint: pointFrom(true),
  get_x: (_: Realm, self: Platform) => pointState(self).x,
  get_y: (_: Realm, self: Platform) => pointState(self).y,
  get_z: (_: Realm, self: Platform) => pointState(self).z,
  get_w: (_: Realm, self: Platform) => pointState(self).w,
  matrixTransform(R: Realm, self: Platform, init: MatrixInit = {}): object {
    const matrix = createMatrix(R, initValues(fixup(R, init))) as Platform;
    return DOMMatrixReadOnly.transformPoint(R, matrix, pointState(self));
  },
};

const DOMPoint = {
  construct: pointConstructor(false),
  static_fromPoint: pointFrom(false),
  set_x: (_: Realm, self: Platform, value: number) => {
    pointState(self).x = value;
  },
  set_y: (_: Realm, self: Platform, value: number) => {
    pointState(self).y = value;
  },
  set_z: (_: Realm, self: Platform, value: number) => {
    pointState(self).z = value;
  },
  set_w: (_: Realm, self: Platform, value: number) => {
    pointState(self).w = value;
  },
};

export const matrixImplementations = (): Record<string, Record<string, unknown>> => ({
  DOMMatrixReadOnly,
  DOMMatrix,
  DOMPointReadOnly,
  DOMPoint,
});
