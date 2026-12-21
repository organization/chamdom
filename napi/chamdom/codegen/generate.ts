import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import type * as W from 'webidl2';

import { extAttr, load } from './idl';
import { parseCssData, parseJsonString } from './schemas';
import type { Interface, Member, Reflection } from './types';

const model = load();
const helpers = new Map<string, string>();
let helperCount = 0;

const STRING_TYPES = new Set(['DOMString', 'USVString', 'ByteString']);
const INTEGER_TYPES: Record<string, [number, boolean]> = {
  byte: [8, true],
  octet: [8, false],
  short: [16, true],
  'unsigned short': [16, false],
  long: [32, true],
  'unsigned long': [32, false],
  'long long': [64, true],
  'unsigned long long': [64, false],
};
const FLOAT_TYPES = new Set(['float', 'double', 'unrestricted float', 'unrestricted double']);
const EVENT_HANDLER_TYPES = new Set(['EventHandler', 'OnErrorEventHandler', 'OnBeforeUnloadEventHandler']);
const BUFFER_TYPES = new Set([
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'Int8Array',
  'Int16Array',
  'Int32Array',
  'Uint8Array',
  'Uint16Array',
  'Uint32Array',
  'Uint8ClampedArray',
  'BigInt64Array',
  'BigUint64Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
]);

const json = (value: unknown): string => JSON.stringify(value);

const withNullable = (
  type: W.IDLTypeDescription,
  nullable: boolean,
  extAttrs: W.ExtendedAttribute[] = type.extAttrs,
): W.IDLTypeDescription =>
  ({
    type: type.type,
    extAttrs,
    generic: type.generic,
    union: type.union,
    idlType: type.idlType,
    nullable,
  }) as W.IDLTypeDescription;

const resolve = (type: W.IDLTypeDescription): W.IDLTypeDescription => {
  if (!type.union && type.generic === '' && typeof type.idlType === 'string') {
    const target = model.typedefs.get(type.idlType);
    if (target !== undefined) {
      const resolved = resolve(target);
      return type.nullable && !resolved.nullable ? withNullable(resolved, true) : resolved;
    }
  }
  return type;
};

const typeName = (type: W.IDLTypeDescription): string => {
  if (type.union) {
    return `(${type.idlType.map(typeName).join(' or ')})${type.nullable ? '?' : ''}`;
  }
  if (type.generic !== '') {
    return `${type.generic}<${(type.idlType as W.IDLTypeDescription[]).map(typeName).join(', ')}>${type.nullable ? '?' : ''}`;
  }
  return `${type.idlType}${type.nullable ? '?' : ''}`;
};

const flatten = (type: W.IDLTypeDescription, inherited: W.ExtendedAttribute[] = []): W.IDLTypeDescription[] => {
  const resolved = resolve(type);
  const attributes = [...inherited, ...type.extAttrs];
  if (resolved.union) {
    return resolved.idlType.flatMap((member) => flatten(member, attributes));
  }
  return attributes.length === 0
    ? [resolved]
    : [withNullable(resolved, resolved.nullable, [...attributes, ...resolved.extAttrs])];
};

const allowsShared = (attributes: W.ExtendedAttribute[]): boolean =>
  attributes.some((attribute) => attribute.name === 'AllowShared');

const bufferKinds = (members: W.IDLTypeDescription[]): string => {
  const names = members.map((member) => member.idlType as string);
  return helper(`kinds:${names.join()}`, (name) => `const ${name} = new Set(${json(names)})`);
};

const includesNullable = (type: W.IDLTypeDescription): boolean => {
  const resolved = resolve(type);
  return (
    resolved.nullable ||
    (resolved.union && resolved.idlType.some(includesNullable)) ||
    model.dictionaries.has(resolved.idlType as string)
  );
};

const helper = (key: string, build: (name: string) => string): string => {
  let name = helpers.get(key);
  if (name === undefined) {
    name = `$h${helperCount++}`;
    helpers.set(key, name);
    helpers.set(`${key}#source`, build(name));
  }
  return name;
};

const ranges = (name: string): [number, number] => {
  const node = model.interfaces.get(name);
  if (node === undefined) {
    throw new Error(`unknown interface ${name}`);
  }
  return [node.index, node.end];
};

const integerMode = (attributes: W.ExtendedAttribute[]): number =>
  attributes.some((attribute) => attribute.name === 'EnforceRange')
    ? 1
    : attributes.some((attribute) => attribute.name === 'Clamp')
      ? 2
      : 0;

const convert = (
  type: W.IDLTypeDescription,
  value: string,
  context: string,
  attributes: W.ExtendedAttribute[] = [],
): string => {
  const resolved = resolve(type);
  const all = [...attributes, ...type.extAttrs, ...resolved.extAttrs];
  if (resolved.nullable && !resolved.union) {
    const inner = convert(withNullable(resolved, false), value, context, attributes);
    return `(${value} === null || ${value} === undefined ? null : ${inner})`;
  }
  if (resolved.union) {
    return `${unionHelper(resolved)}(${value}, ${context})`;
  }
  if (resolved.generic === 'sequence' || resolved.generic === 'FrozenArray' || resolved.generic === 'ObservableArray') {
    const element = (resolved.idlType as W.IDLTypeDescription[])[0];
    const inner = helper(
      `elem:${typeName(element)}`,
      (name) => `function ${name}(v, c) { return ${convert(element, 'v', 'c')} }`,
    );
    const sequence = `$sequence(${value}, ${inner}, ${context})`;
    return resolved.generic === 'FrozenArray' ? `$freeze(${sequence})` : sequence;
  }
  if (resolved.generic === 'record') {
    const [key, item] = resolved.idlType as W.IDLTypeDescription[];
    const keyHelper = helper(
      `elem:${typeName(key)}`,
      (name) => `function ${name}(v, c) { return ${convert(key, 'v', 'c')} }`,
    );
    const valueHelper = helper(
      `elem:${typeName(item)}`,
      (name) => `function ${name}(v, c) { return ${convert(item, 'v', 'c')} }`,
    );
    return `$record(${value}, ${keyHelper}, ${valueHelper}, ${context})`;
  }
  if (resolved.generic === 'Promise') {
    return `Promise.resolve(${value})`;
  }
  const name = resolved.idlType;
  if (name === 'any') {
    return value;
  }
  if (name === 'undefined') {
    return 'undefined';
  }
  if (name === 'boolean') {
    return `!!${value}`;
  }
  if (name === 'DOMString') {
    if (all.some((attribute) => attribute.name === 'LegacyNullToEmptyString')) {
      return `(${value} === null ? '' : $str(${value}))`;
    }
    return `$str(${value})`;
  }
  if (name === 'USVString') {
    return `$usv(${value})`;
  }
  if (name === 'ByteString') {
    return `$byteString(${value}, ${context})`;
  }
  if (name in INTEGER_TYPES) {
    const [bits, signed] = INTEGER_TYPES[name];
    return `$int(${value}, ${bits}, ${signed}, ${integerMode(all)}, ${context})`;
  }
  if (name === 'double') {
    return `$double(${value}, ${context})`;
  }
  if (name === 'float') {
    return `$float(${value}, ${context})`;
  }
  if (name === 'unrestricted double') {
    return `(+${value})`;
  }
  if (name === 'unrestricted float') {
    return `Math.fround(+${value})`;
  }
  if (name === 'object') {
    return `$object(${value}, ${context})`;
  }
  if (name === 'bigint') {
    return `$bigint(${value}, ${context})`;
  }
  if (BUFFER_TYPES.has(name)) {
    return `$buffer(${value}, ${json(name)}, ${allowsShared(all)}, ${context})`;
  }
  if (model.enums.has(name)) {
    return `${enumHelper(name)}(${value}, ${context})`;
  }
  if (model.dictionaries.has(name)) {
    return `${dictionaryHelper(name)}(${value}, ${context})`;
  }
  if (model.callbacks.has(name)) {
    if (extAttr(model.callbacks.get(name)!, 'LegacyTreatNonObjectAsNull') !== undefined) {
      return `($isObject(${value}) ? ${value} : null)`;
    }
    return `$callback(${value}, ${context})`;
  }
  if (model.callbackInterfaces.has(name)) {
    return `$callbackInterface(${value}, ${context})`;
  }
  if (model.interfaces.has(name)) {
    const [start, end] = ranges(name);
    return `$iface(${value}, ${start}, ${end}, ${json(name)}, ${context})`;
  }
  if (name === 'WindowProxy') {
    const [start, end] = ranges('Window');
    return `$iface(${value}, ${start}, ${end}, 'Window', ${context})`;
  }
  return value;
};

const enumHelper = (name: string): string => {
  return helper(`enum:${name}`, (helperName) => {
    const values = model.enums.get(name)!;
    return `const ${helperName}$values = new Set(${json(values)})
function ${helperName}(v, c) {
  const s = $str(v)
  if (!${helperName}$values.has(s)) {
    throw new TypeError(\`\${c} is not a valid enum value of type ${name}.\`)
  }
  return s
}`;
  });
};

// HACK: test libraries pass plain objects as dataTransfer and clipboardData, which jsdom and happy-dom accept.
const LENIENT_MEMBERS: Record<string, string[]> = {
  DragEventInit: ['dataTransfer'],
  ClipboardEventInit: ['clipboardData'],
};

const dictionaryHelper = (name: string): string => {
  return helper(`dictionary:${name}`, (helperName) => {
    const dictionary = model.dictionaries.get(name)!;
    const lines = [`function ${helperName}(v, c) {`, '  $dictionaryBase(v, c)'];
    lines.push(
      dictionary.inheritance !== null && model.dictionaries.has(dictionary.inheritance)
        ? `  const r = ${dictionaryHelper(dictionary.inheritance)}(v, c)`
        : '  const r = {}',
    );
    lines.push('  let m');
    for (const member of [...dictionary.members].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      lines.push(`  m = v === undefined || v === null ? undefined : v[${json(member.name)}]`);
      const context = `\`\${c}: member ${member.name}\``;
      lines.push(`  if (m !== undefined) {`);
      const lenient = LENIENT_MEMBERS[name]?.includes(member.name) === true;
      lines.push(
        `    r[${json(member.name)}] = ${lenient ? 'm' : convert(member.idlType, 'm', context, member.extAttrs)}`,
      );
      if (member.default !== null) {
        lines.push(`  } else {`);
        lines.push(`    r[${json(member.name)}] = ${defaultValue(member.default, member.idlType)}`);
      } else if (member.required) {
        lines.push(`  } else {`);
        lines.push(`    throw new TypeError(\`\${c}: required member ${member.name} is undefined.\`)`);
      }
      lines.push('  }');
    }
    lines.push('  return r', '}');
    return lines.join('\n');
  });
};

const unionHelper = (type: W.IDLTypeDescription): string => {
  const attributes = flatten(type).map((member) => member.extAttrs.map((attribute) => attribute.name).join());
  return helper(`union:${typeName(type)}:${attributes.join('|')}`, (helperName) => {
    const members = flatten(type);
    const names = members.map((member) => (member.generic === '' ? (member.idlType as string) : member.generic));
    const lines = [`function ${helperName}(v, c) {`];
    if (names.includes('undefined')) {
      lines.push('  if (v === undefined) return undefined');
    }
    if (includesNullable(type) && members.every((member) => !model.dictionaries.has(member.idlType as string))) {
      lines.push('  if (v === null || v === undefined) return null');
    }
    const dictionary = members.find((member) => model.dictionaries.has(member.idlType as string));
    if (dictionary !== undefined) {
      lines.push(`  if (v === null || v === undefined) return ${convert(dictionary, 'v', 'c')}`);
    }
    const interfaces = members.filter(
      (member) =>
        member.generic === '' && (model.interfaces.has(member.idlType as string) || member.idlType === 'WindowProxy'),
    );
    for (const member of interfaces) {
      const [start, end] = member.idlType === 'WindowProxy' ? ranges('Window') : ranges(member.idlType as string);
      lines.push(`  if (H.target(v, ${start}, ${end}) !== null) return v`);
    }
    const buffers = members.filter((member) => BUFFER_TYPES.has(member.idlType as string));
    if (buffers.length > 0) {
      const shared = buffers.some((member) => allowsShared(member.extAttrs));
      lines.push(`  if (${bufferKinds(buffers)}.has(H.bufferKind(v))) return ${shared ? 'v' : '$unshared(v, c)'}`);
    }
    const callback = members.find((member) => model.callbacks.has(member.idlType as string));
    if (callback !== undefined) {
      lines.push(`  if (typeof v === 'function') return v`);
    }
    const object = names.includes('object');
    lines.push('  if ($isObject(v)) {');
    const sequence = members.find((member) => member.generic === 'sequence' || member.generic === 'FrozenArray');
    if (sequence !== undefined) {
      const element = (sequence.idlType as W.IDLTypeDescription[])[0];
      const inner = helper(
        `elem:${typeName(element)}`,
        (name) => `function ${name}(e, x) { return ${convert(element, 'e', 'x')} }`,
      );
      lines.push('    const method = v[$iterator]');
      lines.push(`    if (method !== undefined) return $fromIterable(v, method, ${inner}, c)`);
    }
    if (dictionary !== undefined) {
      lines.push(`    return ${convert(dictionary, 'v', 'c')}`);
    }
    const record = members.find((member) => member.generic === 'record');
    if (record !== undefined) {
      lines.push(`    return ${convert(record, 'v', 'c')}`);
    }
    const callbackInterface = members.find((member) => model.callbackInterfaces.has(member.idlType as string));
    if (callbackInterface !== undefined || object) {
      lines.push('    return v');
    }
    lines.push('  }');
    const hasBoolean = names.includes('boolean');
    const numeric = members.find(
      (member) => (member.idlType as string) in INTEGER_TYPES || FLOAT_TYPES.has(member.idlType as string),
    );
    const string = members.find(
      (member) => STRING_TYPES.has(member.idlType as string) || model.enums.has(member.idlType as string),
    );
    if (hasBoolean) {
      lines.push(`  if (typeof v === 'boolean') return v`);
    }
    if (numeric !== undefined) {
      lines.push(`  if (typeof v === 'number') return ${convert(numeric, 'v', 'c')}`);
    }
    if (string !== undefined) {
      lines.push(`  return ${convert(string, 'v', 'c')}`);
    } else if (numeric !== undefined) {
      lines.push(`  return ${convert(numeric, 'v', 'c')}`);
    } else if (hasBoolean) {
      lines.push('  return !!v');
    } else {
      lines.push(`  throw new TypeError(\`\${c} is not of type '${typeName(type)}'.\`)`);
    }
    lines.push('}');
    return lines.join('\n');
  });
};

const defaultValue = (value: W.ValueDescription, type: W.IDLTypeDescription): string => {
  switch (value.type) {
    case 'string':
      return json(value.value);
    case 'number':
      return value.value;
    case 'boolean':
      return `${value.value}`;
    case 'null':
      return 'null';
    case 'Infinity':
      return value.negative ? '-Infinity' : 'Infinity';
    case 'NaN':
      return 'NaN';
    case 'sequence':
      return '[]';
    case 'dictionary':
      return convert(type, 'undefined', "''");
    default:
      return 'undefined';
  }
};

const returns = (type: W.IDLTypeDescription | null, value: string): string => {
  if (type === null) {
    return value;
  }
  const resolved = resolve(type);
  if (resolved.generic === 'sequence') {
    return resolved.nullable ? `((r) => r === null ? null : $array(r))(${value})` : `$array(${value})`;
  }
  if (resolved.generic === 'FrozenArray') {
    return resolved.nullable ? `((r) => r === null ? null : $frozen(r))(${value})` : `$frozen(${value})`;
  }
  if (resolved.generic === 'Promise') {
    return `Promise.resolve(${value})`;
  }
  if (!resolved.union && resolved.idlType === 'undefined') {
    return `void ${value}`;
  }
  return value;
};

const reflectName = (member: W.AttributeMemberType, attribute: W.ExtendedAttribute): string => {
  if (attribute.rhs !== null && attribute.rhs.type === 'string') {
    const parsed = parseJsonString(attribute.rhs.value);
    if (parsed !== undefined) {
      return parsed;
    }
  }
  return member.name.toLowerCase();
};

const REFLECT_ATTRIBUTES = [
  'Reflect',
  'ReflectURL',
  'ReflectNonNegative',
  'ReflectPositive',
  'ReflectPositiveWithFallback',
];

const reflection = (member: W.AttributeMemberType): Reflection | undefined => {
  const primary = REFLECT_ATTRIBUTES.map((name) => extAttr(member, name)).find((attribute) => attribute !== undefined);
  const setterOnly = extAttr(member, 'ReflectSetter');
  const attribute = primary ?? setterOnly;
  if (attribute === undefined) {
    return undefined;
  }
  const content = json(reflectName(member, attribute));
  const type = resolve(member.idlType);
  const typeKey = typeName(type);
  const defaultAttribute = extAttr(member, 'ReflectDefault');
  const fallback =
    defaultAttribute?.rhs !== null && defaultAttribute?.rhs !== undefined
      ? `${defaultAttribute.rhs.value as string}`
      : 'undefined';
  const range = extAttr(member, 'ReflectRange');
  const rangeValues =
    range?.rhs?.type === 'integer-list'
      ? (range.rhs.value as { value: string }[]).map((item) => item.value)
      : undefined;
  const nonNegative = extAttr(member, 'ReflectNonNegative') !== undefined;
  const positive = extAttr(member, 'ReflectPositive') !== undefined;
  const positiveFallback = extAttr(member, 'ReflectPositiveWithFallback') !== undefined;
  let get: string;
  let set: string;
  switch (typeKey) {
    case 'DOMString':
      get =
        extAttr(member, 'ReflectURL') !== undefined
          ? `H.reflect.url(self, ${content})`
          : `H.reflect.string(self, ${content})`;
      set = `H.reflect.setString(self, ${content}, ${convert(type, 'v', "'value'", member.extAttrs)})`;
      break;
    case 'DOMString?':
      get = `H.reflect.nullableString(self, ${content})`;
      set = `H.reflect.setNullableString(self, ${content}, ${convert(type, 'v', "'value'", member.extAttrs)})`;
      break;
    case 'USVString':
      get =
        extAttr(member, 'ReflectURL') !== undefined
          ? `H.reflect.url(self, ${content})`
          : `H.reflect.usvString(self, ${content})`;
      set = `H.reflect.setString(self, ${content}, ${convert(type, 'v', "'value'", member.extAttrs)})`;
      break;
    case 'boolean':
      get = `H.reflect.boolean(self, ${content})`;
      set = `H.reflect.setBoolean(self, ${content}, !!v)`;
      break;
    case 'long':
      get = `H.reflect.long(self, ${content}, ${fallback}, ${nonNegative})`;
      set = `H.reflect.setLong(R, self, ${content}, ${convert(type, 'v', "'value'", member.extAttrs)}, ${nonNegative})`;
      break;
    case 'unsigned long':
      get = `H.reflect.unsignedLong(self, ${content}, ${fallback}, ${positive || positiveFallback}, ${rangeValues === undefined ? 'undefined' : json(rangeValues.map(Number))})`;
      set = `H.reflect.setUnsignedLong(R, self, ${content}, ${convert(type, 'v', "'value'", member.extAttrs)}, ${fallback}, ${positive}, ${positiveFallback})`;
      break;
    case 'double':
      get = `H.reflect.double(self, ${content}, ${fallback}, ${positive})`;
      set = `H.reflect.setDouble(self, ${content}, ${convert(type, 'v', "'value'", member.extAttrs)}, ${positive})`;
      break;
    case 'DOMTokenList':
      get = `H.reflect.tokenList(R, self, ${content})`;
      set = '';
      break;
    default:
      return undefined;
  }
  return setterOnly !== undefined && primary === undefined ? { get: '', set } : { get, set };
};

const memberKey = (member: Member): string => {
  switch (member.type) {
    case 'attribute':
      return member.name;
    case 'operation':
      return member.name ?? '';
    case 'const':
      return member.name;
    default:
      return member.type;
  }
};

const ceWrap = (member: { extAttrs: W.ExtendedAttribute[] }, body: string): string =>
  extAttr(member, 'CEReactions') === undefined
    ? body
    : `H.cePush()\n    try {\n      ${body}\n    } finally {\n      H.cePop()\n    }`;

const isGlobal = (iface: Interface): boolean => extAttr(iface, 'Global') !== undefined;

const globalReceiverInterfaces = new Set<number>();
for (const item of model.order) {
  if (isGlobal(item)) {
    for (let current: Interface | undefined = item; current !== undefined;) {
      globalReceiverInterfaces.add(current.index);
      current = current.inheritance === null ? undefined : model.interfaces.get(current.inheritance);
    }
  }
}

const acceptsGlobalThis = (iface: Interface): boolean => globalReceiverInterfaces.has(iface.index);

const receiver = (iface: Interface, name: string, lenient: boolean): string => {
  const value = acceptsGlobalThis(iface) ? 'this ?? R.global' : 'this';
  if (lenient) {
    return `const self = H.target(${value}, ${iface.index}, ${iface.end})
    if (self === null) return undefined`;
  }
  return `const self = $t(${value}, ${iface.index}, ${iface.end}, ${json(`${iface.name}.${name}`)})`;
};

const argumentList = (argumentsList: W.Argument[]): string => {
  const required = argumentsList.filter((argument) => !argument.optional && !argument.variadic).length;
  return argumentsList
    .map((argument, index) => {
      const name = `a${index}`;
      if (argument.variadic) {
        return `...${name}`;
      }
      return index < required ? name : `${name} = undefined`;
    })
    .join(', ');
};

const convertArguments = (owner: string, argumentsList: W.Argument[]): string[] => {
  const lines: string[] = [];
  argumentsList.forEach((argument, index) => {
    const name = `a${index}`;
    const context = json(`Failed to execute '${owner}': parameter ${index + 1}`);
    if (argument.variadic) {
      lines.push(
        `for (let i = 0; i < ${name}.length; i++) ${name}[i] = ${convert(argument.idlType, `${name}[i]`, context, argument.extAttrs)}`,
      );
    } else if (argument.optional) {
      const isDictionary = model.dictionaries.has(resolve(argument.idlType).idlType as string);
      if (argument.default !== null) {
        lines.push(
          `${name} = ${name} === undefined ? ${defaultValue(argument.default, argument.idlType)} : ${convert(argument.idlType, name, context, argument.extAttrs)}`,
        );
      } else if (isDictionary) {
        lines.push(`${name} = ${convert(argument.idlType, name, context, argument.extAttrs)}`);
      } else {
        lines.push(
          `if (${name} !== undefined) ${name} = ${convert(argument.idlType, name, context, argument.extAttrs)}`,
        );
      }
    } else {
      lines.push(`${name} = ${convert(argument.idlType, name, context, argument.extAttrs)}`);
    }
  });
  return lines;
};

const callArguments = (argumentsList: W.Argument[]): string =>
  argumentsList.map((argument, index) => (argument.variadic ? `...a${index}` : `a${index}`)).join(', ');

const requiredCount = (argumentsList: W.Argument[]): number =>
  argumentsList.filter((argument) => !argument.optional && !argument.variadic).length;

const typeTest = (type: W.IDLTypeDescription, value: string): string => {
  const resolved = resolve(type);
  const name = resolved.generic === '' ? (resolved.idlType as string) : resolved.generic;
  if (resolved.union) {
    const members = flatten(resolved);
    const buffers = members.filter((member) => BUFFER_TYPES.has(member.idlType as string));
    return [
      ...(buffers.length === 0 ? [] : [`${bufferKinds(buffers)}.has(H.bufferKind(${value}))`]),
      ...members.filter((member) => !buffers.includes(member)).map((member) => typeTest(member, value)),
    ].join(' || ');
  }
  if (model.interfaces.has(name)) {
    const [start, end] = ranges(name);
    return `H.target(${value}, ${start}, ${end}) !== null`;
  }
  if (model.dictionaries.has(name) || model.callbackInterfaces.has(name) || name === 'object' || name === 'record') {
    return `($isObject(${value}) || ${value} === undefined || ${value} === null)`;
  }
  if (model.callbacks.has(name)) {
    return `typeof ${value} === 'function'`;
  }
  if (name === 'sequence' || name === 'FrozenArray') {
    return `($isObject(${value}) && typeof ${value}[$iterator] === 'function')`;
  }
  if (BUFFER_TYPES.has(name)) {
    return `H.bufferKind(${value}) === ${json(name)}`;
  }
  if (name === 'boolean') {
    return `typeof ${value} === 'boolean'`;
  }
  if (name in INTEGER_TYPES || FLOAT_TYPES.has(name)) {
    return `typeof ${value} === 'number'`;
  }
  return 'true';
};

const operationBody = (
  iface: Interface,
  name: string,
  overloads: W.OperationMemberType[],
  call: (overload: W.OperationMemberType, args: string) => string,
): { params: string; body: string } => {
  if (overloads.length === 1) {
    const [operation] = overloads;
    const required = requiredCount(operation.arguments);
    const lines = [];
    if (required > 0) {
      lines.push(
        `if (arguments.length < ${required}) throw $arity(${json(`${iface.name}.${name}`)}, ${required}, arguments.length)`,
      );
    }
    lines.push(...convertArguments(`${name}' on '${iface.name}`, operation.arguments));
    lines.push(`return ${returns(operation.idlType, call(operation, callArguments(operation.arguments)))}`);
    return { params: argumentList(operation.arguments), body: lines.join('\n    ') };
  }
  const minimum = Math.min(...overloads.map((operation) => requiredCount(operation.arguments)));
  const lines = [
    `if (arguments.length < ${minimum}) throw $arity(${json(`${iface.name}.${name}`)}, ${minimum}, arguments.length)`,
    'const args = [...arguments]',
  ];
  const maximum = Math.max(...overloads.map((operation) => operation.arguments.length));
  for (let count = maximum; count >= minimum; count--) {
    const candidates = overloads.filter(
      (operation) =>
        requiredCount(operation.arguments) <= count &&
        (operation.arguments.length >= count || operation.arguments.some((argument) => argument.variadic)),
    );
    if (candidates.length === 0) {
      continue;
    }
    lines.push(`if (args.length >= ${count}) {`);
    const tested = candidates.map((operation) => {
      const distinguishing = operation.arguments.findIndex((argument, position) =>
        candidates.some(
          (other) =>
            other !== operation &&
            other.arguments[position] !== undefined &&
            typeName(other.arguments[position].idlType) !== typeName(argument.idlType),
        ),
      );
      return {
        operation,
        test:
          candidates.length === 1 || distinguishing === -1
            ? 'true'
            : typeTest(operation.arguments[distinguishing].idlType, `args[${distinguishing}]`),
      };
    });
    const primitive = (test: string): boolean => /^typeof \S+ === '(number|boolean)'$/.test(test);
    const ordered = [
      ...tested.filter(({ test }) => test !== 'true' && !primitive(test)),
      ...tested.filter(({ test }) => primitive(test)),
      ...tested.filter(({ test }) => test === 'true'),
    ];
    ordered.forEach(({ operation, test: candidateTest }, index) => {
      const test = index === ordered.length - 1 ? 'true' : candidateTest;
      const converted = convertArguments(`${name}' on '${iface.name}`, operation.arguments);
      lines.push(`  if (${test}) {`);
      lines.push(
        `    let [${operation.arguments.map((argument, position) => (argument.variadic ? `...a${position}` : `a${position}`)).join(', ')}] = args`,
      );
      for (const line of converted) {
        lines.push(`    ${line}`);
      }
      lines.push(`    return ${returns(operation.idlType, call(operation, callArguments(operation.arguments)))}`);
      lines.push('  }');
    });
    lines.push('}');
  }
  lines.push(`throw new TypeError(${json(`No overload of ${iface.name}.${name} matches the arguments.`)})`);
  return { params: Array.from({ length: minimum }, (_, index) => `_${index}`).join(', '), body: lines.join('\n    ') };
};

const isLegacyPlatformObject = (iface: Interface): boolean => {
  for (let current: Interface | undefined = iface; current !== undefined;) {
    if (current.members.some((member) => member.type === 'operation' && member.special === 'getter')) {
      return true;
    }
    current = current.inheritance === null ? undefined : model.interfaces.get(current.inheritance);
  }
  return false;
};

const findSpecial = (
  iface: Interface,
  special: string,
  keyType: 'index' | 'name',
): W.OperationMemberType | undefined => {
  for (let current: Interface | undefined = iface; current !== undefined;) {
    const found = current.members.find(
      (member): member is W.OperationMemberType =>
        member.type === 'operation' &&
        member.special === special &&
        member.arguments.length > 0 &&
        (keyType === 'index'
          ? (resolve(member.arguments[0].idlType).idlType as string) === 'unsigned long'
          : STRING_TYPES.has(resolve(member.arguments[0].idlType).idlType as string)),
    );
    if (found !== undefined) {
      return found;
    }
    current = current.inheritance === null ? undefined : model.interfaces.get(current.inheritance);
  }
  return undefined;
};

const ownerOf = (iface: Interface, member: W.OperationMemberType): string => {
  for (let current: Interface | undefined = iface; current !== undefined;) {
    if (current.members.includes(member)) {
      return current.name;
    }
    current = current.inheritance === null ? undefined : model.interfaces.get(current.inheritance);
  }
  return iface.name;
};

const legacyHandler = (iface: Interface): string => {
  const watchedProto = iface.name === 'NodeList';
  const indexed = findSpecial(iface, 'getter', 'index');
  const named = findSpecial(iface, 'getter', 'name');
  const indexedSetter = findSpecial(iface, 'setter', 'index');
  const namedSetter = findSpecial(iface, 'setter', 'name');
  const namedDeleter = findSpecial(iface, 'deleter', 'name');
  const entries: string[] = [];
  const implName = (operation: W.OperationMemberType, fallback: string): string =>
    `I.${ownerOf(iface, operation)}[${json(operation.name || fallback)}]`;
  const reactions = (operation: W.OperationMemberType, call: string): string =>
    extAttr(operation, 'CEReactions') === undefined
      ? call
      : `{\n      H.cePush()\n      try {\n        return ${call}\n      } finally {\n        H.cePop()\n      }\n    }`;
  if (indexed !== undefined) {
    const owner = ownerOf(iface, indexed);
    entries.push(`length: (t) => I.${owner}.get_length(R, t)`);
    entries.push(`item: (t, i) => ${implName(indexed, 'indexedGetter')}(R, t, i)`);
    entries.push(`at: typeof I.${owner}.indexedAt === 'function' ? I.${owner}.indexedAt : undefined`);
    if (named === undefined) {
      entries.push(`proto: ${watchedProto ? '$proxiedP' : 'P'}`);
      if (watchedProto) {
        entries.push('protoState: $protoState');
      }
      if (owner === iface.name) {
        entries.push(`fastGet: typeof I.${owner}.fastGet === 'function' ? I.${owner}.fastGet : undefined`);
      }
      entries.push(`fastSet: typeof I.${owner}.fastSet === 'function' ? I.${owner}.fastSet : undefined`);
    }
  }
  if (named !== undefined) {
    entries.push(`named: (t, k) => ${implName(named, 'namedGetter')}(R, t, k)`);
    const owner = ownerOf(iface, named);
    entries.push(`names: (t) => I.${owner}.supportedPropertyNames(R, t)`);
    entries.push(
      `hasName: typeof I.${owner}.isSupportedPropertyName === 'function' ? (t, k) => I.${owner}.isSupportedPropertyName(R, t, k) : undefined`,
    );
  }
  if (indexedSetter !== undefined) {
    entries.push(
      `setItem: (t, i, v) => ${reactions(indexedSetter, `${implName(indexedSetter, 'indexedSetter')}(R, t, i, ${convert(indexedSetter.arguments[1].idlType, 'v', "'value'")})`)}`,
    );
  }
  if (namedSetter !== undefined) {
    entries.push(
      `setNamed: (t, k, v) => ${reactions(namedSetter, `${implName(namedSetter, 'namedSetter')}(R, t, k, ${convert(namedSetter.arguments[1].idlType, 'v', "'value'")})`)}`,
    );
  }
  if (namedDeleter !== undefined) {
    entries.push(
      `deleteNamed: (t, k) => ${reactions(namedDeleter, `${implName(namedDeleter, 'namedDeleter')}(R, t, k)`)}`,
    );
  }
  if (extAttr(iface, 'LegacyOverrideBuiltIns') !== undefined) {
    entries.push('overrideBuiltins: true');
  }
  if (extAttr(iface, 'LegacyUnenumerableNamedProperties') !== undefined) {
    entries.push('unenumerableNamed: true');
  }
  const unforgeable: string[] = [];
  for (let current: Interface | undefined = iface; current !== undefined;) {
    for (const member of current.members) {
      if (
        (member.type === 'attribute' || member.type === 'operation') &&
        member.name &&
        extAttr(member, 'LegacyUnforgeable') !== undefined
      ) {
        unforgeable.push(member.name);
      }
    }
    current = current.inheritance === null ? undefined : model.interfaces.get(current.inheritance);
  }
  if (unforgeable.length > 0) {
    entries.push('hasUnforgeable: true');
    if (named !== undefined) {
      entries.push(`unforgeable: ${json(unforgeable)}`);
    }
  }
  const conditions = [
    ...(indexed === undefined ? [] : [`typeof ${implName(indexed, 'indexedGetter')} === 'function'`]),
    ...(named === undefined ? [] : [`typeof ${implName(named, 'namedGetter')} === 'function'`]),
  ];
  return `if (${conditions.join(' && ')}) R.legacy[${iface.index}] = $legacyHandler({ ${entries.join(', ')} })`;
};

const emitInterface = (iface: Interface): string => {
  const watchedProto = iface.name === 'NodeList';
  const parent = iface.inheritance === null ? undefined : model.interfaces.get(iface.inheritance);
  const lines: string[] = [];
  const impl = `I.${iface.name}`;
  const global = isGlobal(iface);
  const parentCheck = parent === undefined ? '' : ` && C[${parent.index}] !== undefined`;
  lines.push(`if (${impl} !== undefined${parentCheck}) {`);
  const constructors = iface.members.filter(
    (member): member is W.ConstructorMemberType => member.type === 'constructor',
  );
  const extendsClause = parent === undefined ? '' : ` extends C[${parent.index}]`;
  if (hasHTMLConstructor(iface)) {
    lines.push(`  const X = class ${iface.name}${extendsClause} {`);
    lines.push(`    constructor() {`);
    lines.push(`      return I.HTMLElement.htmlConstructor(R, new.target, ${iface.index})`);
    lines.push('    }');
    lines.push('  }');
  } else if (constructors.length > 0) {
    const overloads = constructors.map(
      (constructor) =>
        ({
          type: 'operation',
          special: null,
          idlType: null,
          name: 'constructor',
          arguments: constructor.arguments,
          extAttrs: constructor.extAttrs,
        }) as unknown as W.OperationMemberType,
    );
    const { params, body } = operationBody(
      iface,
      'constructor',
      overloads,
      (_, args) => `${impl}.construct(R, new.target${args === '' ? '' : `, ${args}`})`,
    );
    lines.push(`  const X = class ${iface.name}${extendsClause} {`);
    lines.push(`    constructor(${params}) {`);
    lines.push(`    ${body}`);
    lines.push('    }');
    lines.push('  }');
    const length = Math.min(...constructors.map((constructor) => requiredCount(constructor.arguments)));
    lines.push(`  $defineProperty(X, 'length', { value: ${length} })`);
  } else if (watchedProto) {
    lines.push(`  const X = function ${iface.name}() {`);
    lines.push(`    throw new TypeError('Illegal constructor')`);
    lines.push('  }');
  } else {
    lines.push(`  const X = class ${iface.name}${extendsClause} {`);
    lines.push(`    constructor() {`);
    lines.push(`      throw new TypeError('Illegal constructor')`);
    lines.push('    }');
    lines.push('  }');
  }
  lines.push(`  C[${iface.index}] = X`);
  if (watchedProto) {
    lines.push('  const $rawP = $create(Object.prototype)');
    lines.push(
      `  $defineProperty($rawP, 'constructor', { value: X, writable: true, enumerable: false, configurable: true })`,
    );
    lines.push('  const $protoState = { clean: true }');
    lines.push('  const P = $rawP');
  } else {
    lines.push('  const P = X.prototype');
  }
  lines.push('  $dictionaryMode(P)');
  if (iface.name === 'DOMException') {
    lines.push('  Object.setPrototypeOf(P, Error.prototype)');
  }
  lines.push(`  $defineProperty(P, $toStringTag, { value: ${json(iface.name)}, configurable: true })`);
  const target = global ? 'G' : 'P';
  if (global) {
    lines.push('  const G = R.globalDescriptors = {}');
    lines.push('  $dictionaryMode(G)');
  }
  const unforgeable: string[] = [];
  const unscopable: string[] = [];
  const byName = new Map<string, W.OperationMemberType[]>();
  const statics = new Map<string, W.OperationMemberType[]>();
  for (const member of iface.members) {
    if (member.type === 'operation' && member.name !== null && member.name !== '') {
      const map = member.special === 'static' ? statics : byName;
      map.set(member.name, [...(map.get(member.name) ?? []), member]);
    }
  }
  const emitted = new Set<string>();
  for (const member of iface.members) {
    const key = memberKey(member);
    if (member.type === 'const') {
      lines.push(`  $constant(X, ${json(member.name)}, ${defaultValue(member.value, member.idlType)})`);
      lines.push(`  $constant(P, ${json(member.name)}, ${defaultValue(member.value, member.idlType)})`);
      continue;
    }
    if (member.type === 'attribute') {
      if (emitted.has(`attribute:${key}`)) {
        continue;
      }
      emitted.add(`attribute:${key}`);
      const unforgeableMember = extAttr(member, 'LegacyUnforgeable') !== undefined;
      const destination = member.special === 'static' ? 'X' : unforgeableMember ? 'U' : target;
      if (unforgeableMember) {
        unforgeable.push(member.name);
      }
      if (extAttr(member, 'Unscopable') !== undefined) {
        unscopable.push(member.name);
      }
      lines.push(...emitAttribute(iface, member, destination));
      if (member.special === 'stringifier') {
        lines.push(`  if ($hasOwn(${destination}, ${json(member.name)})) {`);
        lines.push(`    const getter = $getOwnPropertyDescriptor(${destination}, ${json(member.name)}).get`);
        lines.push(
          `    $method(${destination}, 'toString', { toString() { return $apply(getter, this, []) } }.toString)`,
        );
        lines.push('  }');
      }
      continue;
    }
    if (member.type === 'operation') {
      if (member.special === 'stringifier' && (member.name === null || member.name === '')) {
        lines.push(`  if (${impl}.toString !== undefined) $method(${target}, 'toString', { toString() {`);
        lines.push(`    ${receiver(iface, 'toString', false)}`);
        lines.push(`    return ${impl}.toString(R, self)`);
        lines.push('  } }.toString)');
        continue;
      }
      if (
        member.name === null ||
        member.name === '' ||
        emitted.has(`operation:${member.special === 'static'}:${key}`)
      ) {
        continue;
      }
      emitted.add(`operation:${member.special === 'static'}:${key}`);
      if (extAttr(member, 'Unscopable') !== undefined) {
        unscopable.push(member.name);
      }
      const isStatic = member.special === 'static';
      const overloads = (isStatic ? statics : byName).get(member.name)!;
      const unforgeableMember = extAttr(member, 'LegacyUnforgeable') !== undefined;
      if (unforgeableMember) {
        unforgeable.push(member.name);
      }
      const implName = isStatic ? `static_${member.name}` : member.name;
      if (member.name === 'toJSON' && extAttr(member, 'Default') !== undefined) {
        lines.push(`  $method(${target}, 'toJSON', { toJSON() {`);
        lines.push(`    ${receiver(iface, 'toJSON', false)}`);
        lines.push(`    const result = {}`);
        for (const name of jsonAttributes(iface)) {
          lines.push(`    result[${json(name)}] = this[${json(name)}]`);
        }
        lines.push('    return result');
        lines.push('  } }.toJSON)');
        continue;
      }
      const rejects = overloads.every(
        (operation) => operation.idlType !== null && resolve(operation.idlType).generic === 'Promise',
      );
      const singleVariadic =
        !isStatic &&
        !rejects &&
        overloads.length === 1 &&
        overloads[0].arguments.length === 1 &&
        overloads[0].arguments[0].variadic;
      const { params, body } = singleVariadic
        ? (() => {
            const operation = overloads[0];
            const argument = operation.arguments[0];
            const context = json(`Failed to execute '${member.name}' on '${iface.name}': parameter 1`);
            const oneMethod = `${implName}1`;
            const convertedOne = convert(argument.idlType, 'arguments[0]', context, argument.extAttrs);
            const convertedLoop = convert(argument.idlType, 'arguments[i]', context, argument.extAttrs);
            return {
              params: '',
              body: [
                `if (arguments.length === 1 && typeof ${impl}[${json(oneMethod)}] === 'function') {`,
                `  return ${returns(operation.idlType, `${impl}[${json(oneMethod)}](R, self, ${convertedOne})`)}`,
                `}`,
                `const a0 = []`,
                `for (let i = 0; i < arguments.length; i++) a0.push(${convertedLoop})`,
                `return ${returns(operation.idlType, `${impl}[${json(implName)}](R, self, ...a0)`)}`,
              ].join('\n    '),
            };
          })()
        : operationBody(iface, member.name, overloads, (_, args) =>
            isStatic
              ? `${impl}.${implName}(R${args === '' ? '' : `, ${args}`})`
              : `${impl}[${json(implName)}](R, self${args === '' ? '' : `, ${args}`})`,
          );
      const destination = isStatic ? 'X' : unforgeableMember ? 'U' : target;
      const prefix = isStatic ? '' : `${receiver(iface, member.name, false)}\n    `;
      lines.push(
        `  if (typeof ${impl}[${json(implName)}] === 'function') $method(${destination}, ${json(member.name)}, { ${json(member.name)}(${params}) {`,
      );
      lines.push(
        rejects
          ? `    try {\n    ${prefix}${ceWrap(member, body)}\n    } catch (error) {\n      return Promise.reject(error)\n    }`
          : `    ${prefix}${ceWrap(member, body)}`,
      );
      lines.push(`  } }[${json(member.name)}])`);
      continue;
    }
    if (member.type === 'iterable') {
      lines.push(...emitIterable(iface, member));
    }
    if (member.type === 'setlike') {
      lines.push(...emitSetlike(iface, member));
    }
    if (member.type === 'maplike') {
      lines.push(...emitMaplike(iface, member));
    }
  }
  if (unforgeable.length > 0) {
    const index = lines.findIndex((line) => line.startsWith('  const P = X.prototype'));
    lines.splice(index + 1, 0, `  const U = {}`);
    lines.push(`  R.unforgeable[${iface.index}] = U`);
  }
  if (unscopable.length > 0) {
    lines.push(
      `  $defineProperty(P, $unscopables, { value: Object.assign(Object.create(null), ${json(Object.fromEntries(unscopable.map((name) => [name, true])))}), configurable: true })`,
    );
  }
  const ownIndexedGetter = iface.members.some(
    (member) =>
      member.type === 'operation' &&
      member.special === 'getter' &&
      member.arguments.length > 0 &&
      (resolve(member.arguments[0].idlType).idlType as string) === 'unsigned long',
  );
  if (ownIndexedGetter && !iface.members.some((member) => member.type === 'iterable')) {
    lines.push(`  $method(P, $iterator, $ArrayPrototype.values)`);
  }
  if (watchedProto) {
    lines.push('  const $proxiedP = new Proxy($rawP, {');
    lines.push('    defineProperty(t, k, d) { $protoState.clean = false; return Reflect.defineProperty(t, k, d) },');
    lines.push('    deleteProperty(t, k) { $protoState.clean = false; return Reflect.deleteProperty(t, k) },');
    lines.push('    set(t, k, v, r) { $protoState.clean = false; return Reflect.set(t, k, v, r) },');
    lines.push('    setPrototypeOf(t, p) { $protoState.clean = false; return Reflect.setPrototypeOf(t, p) },');
    lines.push('  })');
    lines.push(
      `  $defineProperty(X, 'prototype', { value: $proxiedP, writable: false, enumerable: false, configurable: false })`,
    );
  }
  if (isLegacyPlatformObject(iface) && !global) {
    lines.push(`  ${legacyHandler(iface)}`);
  }
  for (const attribute of iface.extAttrs.filter((item) => item.name === 'LegacyFactoryFunction')) {
    if (attribute.rhs?.type !== 'identifier') {
      continue;
    }
    const factory = attribute.rhs.value;
    const operation = {
      type: 'operation',
      special: null,
      idlType: null,
      name: factory,
      arguments: attribute.arguments,
      extAttrs: [],
    } as unknown as W.OperationMemberType;
    const { params, body } = operationBody(
      iface,
      factory,
      [operation],
      (_, args) => `${impl}.factory_${factory}(R, new.target${args === '' ? '' : `, ${args}`})`,
    );
    lines.push(`  if (${impl}.factory_${factory} !== undefined) {`);
    lines.push(`    const F = function ${factory}(${params}) {`);
    lines.push(
      `      if (new.target === undefined) throw new TypeError(${json(`Class constructor ${factory} cannot be invoked without 'new'`)})`,
    );
    lines.push(`      ${body}`);
    lines.push('    }');
    lines.push(
      `    $defineProperty(F, 'prototype', { value: P, writable: false, enumerable: false, configurable: false })`,
    );
    lines.push(`    R.exposed[${json(factory)}] = F`);
    lines.push('  }');
  }
  lines.push(`  R.exposed[${json(iface.name)}] = X`);
  lines.push('  return X');
  lines.push('}');
  const lazyLines = [
    `B[${iface.index}] = () => {`,
    ...lines.slice(1, -1),
    '}',
    `if (avail[${iface.index}] === 1) {`,
    `  L[${json(iface.name)}] = () => ensure(${iface.index})`,
  ];
  for (const attribute of iface.extAttrs.filter((item) => item.name === 'LegacyFactoryFunction')) {
    if (attribute.rhs?.type !== 'identifier') {
      continue;
    }
    const factory = attribute.rhs.value;
    lazyLines.push(
      `  if (${impl}.factory_${factory} !== undefined) L[${json(factory)}] = () => (ensure(${iface.index}), R.exposed[${json(factory)}])`,
    );
  }
  lazyLines.push('}');
  return lazyLines.join('\n');
};

const hasHTMLConstructor = (iface: Interface): boolean => {
  return iface.members.some(
    (member) => member.type === 'constructor' && extAttr(member, 'HTMLConstructor') !== undefined,
  );
};

const jsonAttributes = (iface: Interface): string[] => {
  const names: string[] = [];
  const chain: Interface[] = [];
  for (let current: Interface | undefined = iface; current !== undefined;) {
    chain.unshift(current);
    current = current.inheritance === null ? undefined : model.interfaces.get(current.inheritance);
  }
  for (const current of chain) {
    if (!current.members.some((member) => member.type === 'operation' && member.name === 'toJSON')) {
      continue;
    }
    for (const member of current.members) {
      if (member.type === 'attribute' && member.special !== 'static') {
        names.push(member.name);
      }
    }
  }
  return names;
};

const emitAttribute = (iface: Interface, member: W.AttributeMemberType, destination: string): string[] => {
  const impl = `I.${iface.name}`;
  const lines: string[] = [];
  const name = member.name;
  const key = json(name);
  const lenient = extAttr(member, 'LegacyLenientThis') !== undefined;
  const resolvedType = resolve(member.idlType);
  const isEventHandler = !resolvedType.union && EVENT_HANDLER_TYPES.has(member.idlType.idlType as string);
  const reflected = isEventHandler ? undefined : reflection(member);
  const isStatic = member.special === 'static';
  const self = isStatic ? '' : `${receiver(iface, name, lenient)}\n    `;
  const implMember = (prefix: string): string =>
    /^[A-Za-z_$][\w$]*$/.test(name) ? `${impl}.${prefix}${name}` : `${impl}[${json(prefix + name)}]`;
  const implGet = implMember(isStatic ? 'static_get_' : 'get_');
  const implSet = implMember(isStatic ? 'static_set_' : 'set_');
  const converted = convert(
    member.idlType,
    'v',
    json(`Failed to set the '${name}' property on '${iface.name}'`),
    member.extAttrs,
  );
  const callGet = `return ${returns(member.idlType, isStatic ? `${implGet}(R)` : `${implGet}(R, self)`)}`;
  let callSet = isStatic ? `${implSet}(R, ${converted})` : `${implSet}(R, self, ${converted})`;
  if (!resolvedType.union && model.enums.has(resolvedType.idlType as string)) {
    callSet = `const s = $str(v)\n      if (!${enumHelper(resolvedType.idlType as string)}$values.has(s)) return\n      ${implSet}(R, self, s)`;
  }
  let readonlySetter: string | undefined;
  const putForwards = extAttr(member, 'PutForwards');
  if (putForwards !== undefined && putForwards.rhs?.type === 'identifier') {
    readonlySetter = `const target = this[${key}]
      if (!$isObject(target)) throw new TypeError(${json(`${iface.name}.${name} is not an object.`)})
      Reflect.set(target, ${json(putForwards.rhs.value)}, v)`;
  } else if (extAttr(member, 'Replaceable') !== undefined) {
    readonlySetter = `$defineProperty(${acceptsGlobalThis(iface) ? 'this ?? R.global' : 'this'}, ${key}, { value: v, writable: true, enumerable: true, configurable: true })`;
  } else if (extAttr(member, 'LegacyLenientSetter') !== undefined) {
    readonlySetter = '';
  }
  const accessor = (condition: string, getter: string, setter: string | undefined): void => {
    lines.push(`  if (${condition}) $accessor(${destination}, ${key}, {`);
    lines.push(`    get ${key}() {`);
    lines.push(`    ${self}${getter}`);
    lines.push('    },');
    if (setter !== undefined) {
      lines.push(`    set ${key}(v) {`);
      lines.push(`    ${self}${ceWrap(member, setter)}`);
      lines.push('    },');
    }
    lines.push('  })');
  };
  if (
    isEventHandler &&
    !member.readonly &&
    extAttr(member, 'LegacyLenientThis') === undefined &&
    extAttr(member, 'LegacyUnforgeable') === undefined
  ) {
    lines.push(`  $eventHandler(${destination}, ${key}, ${iface.index}, ${iface.end})`);
    return lines;
  }
  if (isEventHandler) {
    accessor(
      'I.EventTarget.getEventHandler !== undefined',
      `return I.EventTarget.getEventHandler(R, self, ${json(name.slice(2))})`,
      member.readonly ? readonlySetter : `I.EventTarget.setEventHandler(R, self, ${json(name.slice(2))}, v)`,
    );
    return lines;
  }
  const idGet = `${implGet}_id`;
  const fastGetEligible =
    !isStatic &&
    !lenient &&
    !acceptsGlobalThis(iface) &&
    !isEventHandler &&
    returns(member.idlType, '_') === '_' &&
    /^[A-Za-z_$][\w$]*$/.test(name);
  const fastSetter = member.readonly
    ? readonlySetter
    : reflected === undefined || reflected.set === ''
      ? callSet
      : `if (${implSet} !== undefined) {\n      ${callSet}\n      } else {\n      ${reflected.set}\n      }`;
  const emitDefaultAccessor = (): void => {
    if (reflected === undefined) {
      accessor(`${implGet} !== undefined`, callGet, member.readonly ? readonlySetter : callSet);
      return;
    }
    const setter = member.readonly
      ? readonlySetter
      : reflected.set === ''
        ? callSet
        : `if (${implSet} !== undefined) {\n      ${callSet}\n      } else {\n      ${reflected.set}\n      }`;
    if (reflected.get === '') {
      accessor(`${implGet} !== undefined`, callGet, setter);
      return;
    }
    lines.push(`  if (${implGet} !== undefined) {`);
    accessor('true', callGet, setter);
    lines.push('  } else {');
    accessor('true', `return ${reflected.get}`, setter);
    lines.push('  }');
  };
  if (fastGetEligible) {
    lines.push(`  if (${idGet} !== undefined) {`);
    lines.push(`    $accessor(${destination}, ${key}, {`);
    lines.push(`      get ${key}() {`);
    lines.push(
      `      const id = $tid(this, ${iface.index}, ${iface.end}, ${json(`${iface.name}.${name}`)})\n      return ${idGet}(id)`,
    );
    lines.push('      },');
    if (fastSetter !== undefined) {
      lines.push(`      set ${key}(v) {`);
      lines.push(`      ${self}${ceWrap(member, fastSetter)}`);
      lines.push('      },');
    }
    lines.push('    })');
    lines.push('  } else {');
    emitDefaultAccessor();
    lines.push('  }');
    return lines;
  }
  emitDefaultAccessor();
  return lines;
};

const emitIterable = (iface: Interface, member: W.IterableDeclarationMemberType): string[] => {
  const impl = `I.${iface.name}`;
  const lines: string[] = [];
  const check = `const self = $t(${acceptsGlobalThis(iface) ? 'this ?? R.global' : 'this'}, ${iface.index}, ${iface.end}, ${json(iface.name)})`;
  if (member.idlType.length === 1 && findSpecial(iface, 'getter', 'index') !== undefined) {
    lines.push(`  $method(P, $iterator, $ArrayPrototype.values)`);
    lines.push(`  $method(P, 'entries', $ArrayPrototype.entries)`);
    lines.push(`  $method(P, 'keys', $ArrayPrototype.keys)`);
    lines.push(`  $method(P, 'values', $ArrayPrototype.values)`);
    lines.push(`  $method(P, 'forEach', $ArrayPrototype.forEach)`);
    return lines;
  }
  lines.push(`  {`);
  lines.push(
    `    const make = $pairIterator(${json(iface.name)}, (t) => ${member.idlType.length === 1 ? `${impl}.values(R, t).map((v) => [v, v])` : `${impl}.pairs(R, t)`})`,
  );
  lines.push(`    $method(P, 'entries', { entries() { ${check}\n      return make(self, 2) } }.entries)`);
  lines.push(`    $method(P, 'keys', { keys() { ${check}\n      return make(self, 0) } }.keys)`);
  lines.push(`    $method(P, 'values', { values() { ${check}\n      return make(self, 1) } }.values)`);
  lines.push(`    $method(P, $iterator, ${member.idlType.length === 1 ? 'P.values' : 'P.entries'})`);
  lines.push(`    $method(P, 'forEach', { forEach(callback, thisArg = undefined) {`);
  lines.push(`      ${check}`);
  lines.push(`      $callback(callback, "Failed to execute 'forEach' on '${iface.name}': parameter 1")`);
  lines.push(
    `      const list = ${member.idlType.length === 1 ? `${impl}.values(R, self).map((v) => [v, v])` : `${impl}.pairs(R, self)`}`,
  );
  lines.push('      for (let i = 0; i < list.length; i++) $apply(callback, thisArg, [list[i][1], list[i][0], this])');
  lines.push('    } }.forEach)');
  lines.push('  }');
  return lines;
};

const declarationArgument = (
  iface: Interface,
  operation: string,
  type: W.IDLTypeDescription,
  position: number,
): string =>
  convert(
    type,
    position === 0 ? 'key' : 'value',
    json(`Failed to execute '${operation}' on '${iface.name}': parameter ${position + 1}`),
  );

const declarationMethods = (
  iface: Interface,
  check: string,
  operations: [name: string, params: string, args: string][],
): string[] => {
  const impl = `I.${iface.name}`;
  const own = (name: string): boolean => iface.members.some((item) => item.type === 'operation' && item.name === name);
  return operations
    .filter(([name]) => !own(name))
    .map(
      ([name, params, args]) =>
        `    if (typeof ${impl}.${name} === 'function') $method(P, '${name}', { ${name}(${params}) { ${check}\n      return ${impl}.${name}(R, self${args === '' ? '' : `, ${args}`}) } }.${name})`,
    );
};

const emitSetlike = (iface: Interface, member: W.DeclarationMemberType): string[] => {
  const impl = `I.${iface.name}`;
  const check = `const self = $t(${acceptsGlobalThis(iface) ? 'this ?? R.global' : 'this'}, ${iface.index}, ${iface.end}, ${json(iface.name)})`;
  const element = member.idlType[0];
  const lines = ['  {'];
  lines.push(`    const backing = ${impl}.backingSet`);
  lines.push(
    `    const make = backing === undefined ? $pairIterator(${json(iface.name)}, (t) => ${impl}.values(R, t).map((v) => [v, v])) : (t, kind) => $apply(kind === 2 ? $SetPrototype.entries : $SetPrototype.values, backing(R, t), [])`,
  );
  lines.push(`    $method(P, 'entries', { entries() { ${check}\n      return make(self, 2) } }.entries)`);
  lines.push(`    $method(P, 'values', { values() { ${check}\n      return make(self, 1) } }.values)`);
  lines.push(`    $method(P, 'keys', P.values)`);
  lines.push(`    $method(P, $iterator, P.values)`);
  lines.push(`    $method(P, 'forEach', { forEach(callback, thisArg = undefined) {`);
  lines.push(`      ${check}`);
  lines.push(`      $callback(callback, "Failed to execute 'forEach' on '${iface.name}': parameter 1")`);
  lines.push(`      const list = ${impl}.values(R, self)`);
  lines.push('      for (let i = 0; i < list.length; i++) $apply(callback, thisArg, [list[i], list[i], this])');
  lines.push('    } }.forEach)');
  lines.push(
    `    $accessor(P, 'size', { get size() { ${check}\n      return backing === undefined ? ${impl}.values(R, self).length : backing(R, self).size } })`,
  );
  lines.push(
    `    $method(P, 'has', { has(key) { ${check}\n      key = ${declarationArgument(iface, 'has', element, 0)}\n      return backing === undefined ? ${impl}.values(R, self).includes(key) : backing(R, self).has(key) } }.has)`,
  );
  if (!member.readonly) {
    lines.push(
      ...declarationMethods(iface, check, [
        ['add', 'key', declarationArgument(iface, 'add', element, 0)],
        ['delete', 'key', declarationArgument(iface, 'delete', element, 0)],
        ['clear', '', ''],
      ]),
    );
  }
  lines.push('  }');
  return lines;
};

const emitMaplike = (iface: Interface, member: W.DeclarationMemberType): string[] => {
  const impl = `I.${iface.name}`;
  const check = `const self = $t(${acceptsGlobalThis(iface) ? 'this ?? R.global' : 'this'}, ${iface.index}, ${iface.end}, ${json(iface.name)})`;
  const [keyType, valueType] = member.idlType;
  if (keyType === undefined || valueType === undefined) {
    throw new Error(`maplike on ${iface.name} missing key/value type`);
  }
  const lines = ['  {'];
  lines.push(`    const make = $pairIterator(${json(iface.name)}, (t) => ${impl}.pairs(R, t))`);
  lines.push(`    const find = (t, key) => ${impl}.pairs(R, t).find((pair) => pair[0] === key)`);
  lines.push(`    $method(P, 'entries', { entries() { ${check}\n      return make(self, 2) } }.entries)`);
  lines.push(`    $method(P, 'keys', { keys() { ${check}\n      return make(self, 0) } }.keys)`);
  lines.push(`    $method(P, 'values', { values() { ${check}\n      return make(self, 1) } }.values)`);
  lines.push(`    $method(P, $iterator, P.entries)`);
  lines.push(`    $method(P, 'forEach', { forEach(callback, thisArg = undefined) {`);
  lines.push(`      ${check}`);
  lines.push(`      $callback(callback, "Failed to execute 'forEach' on '${iface.name}': parameter 1")`);
  lines.push(`      const list = ${impl}.pairs(R, self)`);
  lines.push('      for (let i = 0; i < list.length; i++) $apply(callback, thisArg, [list[i][1], list[i][0], this])');
  lines.push('    } }.forEach)');
  lines.push(`    $accessor(P, 'size', { get size() { ${check}\n      return ${impl}.pairs(R, self).length } })`);
  for (const name of ['get', 'has']) {
    lines.push(
      `    $method(P, ${json(name)}, { ${json(name)}(key) { ${check}\n      const pair = find(self, ${declarationArgument(iface, name, keyType, 0)})\n      return ${name === 'get' ? 'pair?.[1]' : 'pair !== undefined'} } }[${json(name)}])`,
    );
  }
  if (!member.readonly) {
    lines.push(
      ...declarationMethods(iface, check, [
        [
          'set',
          'key, value',
          `${declarationArgument(iface, 'set', keyType, 0)}, ${declarationArgument(iface, 'set', valueType, 1)}`,
        ],
        ['delete', 'key', declarationArgument(iface, 'delete', keyType, 0)],
        ['clear', '', ''],
      ]),
    );
  }
  lines.push('  }');
  return lines;
};

const emitCallbackInterfaceObjects = (): string => {
  const lines: string[] = [];
  for (const [name, callbackInterface] of model.callbackInterfaces) {
    const constants = callbackInterface.members.filter(
      (member): member is W.ConstantMemberType => member.type === 'const',
    );
    if (constants.length === 0) {
      continue;
    }
    lines.push(`L[${json(name)}] = () => R.exposed[${json(name)}] ??= (() => {`);
    lines.push(`  const X = { ${name}() { throw new TypeError('Illegal constructor') } }[${json(name)}]`);
    for (const constant of constants) {
      lines.push(`  $constant(X, ${json(constant.name)}, ${defaultValue(constant.value, constant.idlType)})`);
    }
    lines.push('  return X');
    lines.push('})()');
  }
  return lines.join('\n');
};

const emitNamespaces = (): string => {
  const lines: string[] = [];
  for (const [name, members] of model.namespaces) {
    const impl = `I.${name}`;
    const pseudo = { name, index: -1, end: -1 } as unknown as Interface;
    lines.push(`if (${impl} !== undefined) L[${json(name)}] = () => R.exposed[${json(name)}] ??= (() => {`);
    lines.push('  const N = {}');
    lines.push(`  $defineProperty(N, $toStringTag, { value: ${json(name)}, configurable: true })`);
    const byName = new Map<string, W.OperationMemberType[]>();
    for (const member of members) {
      if (member.type === 'operation' && member.name) {
        byName.set(member.name, [...(byName.get(member.name) ?? []), member]);
      }
    }
    for (const [operationName, overloads] of byName) {
      const { params, body } = operationBody(
        pseudo,
        operationName,
        overloads,
        (_, args) => `${impl}[${json(operationName)}](R${args === '' ? '' : `, ${args}`})`,
      );
      lines.push(
        `  if (typeof ${impl}[${json(operationName)}] === 'function') $method(N, ${json(operationName)}, { ${json(operationName)}(${params}) {`,
      );
      lines.push(`    ${body}`);
      lines.push(`  } }[${json(operationName)}])`);
    }
    for (const member of members) {
      if (member.type === 'attribute') {
        lines.push(
          `  if (${impl}.get_${member.name} !== undefined) $accessor(N, ${json(member.name)}, { get ${json(member.name)}() { return ${impl}.get_${member.name}(R) } })`,
        );
      }
    }
    lines.push('  return N');
    lines.push('})()');
  }
  return lines.join('\n');
};

const body = model.order.map(emitInterface).join('\n');
const callbackObjects = emitCallbackInterfaceObjects();
const helperSources = [...helpers].filter(([key]) => key.endsWith('#source')).map(([, source]) => source);
const prelude = readFileSync(new URL('./prelude.js', import.meta.url), 'utf8');
const parentIndices = model.order.map((iface) =>
  iface.inheritance === null ? -1 : model.interfaces.get(iface.inheritance)!.index,
);
const eagerInterfaces = ['Window', 'Document', 'HTMLBodyElement', 'NodeList'].map(
  (name) => model.interfaces.get(name)!.index,
);
const script = `(function (I, H, R) {
${prelude}
${helperSources.join('\n')}
const C = R.classes
const L = R.lazyExposed
const P = ${json(parentIndices)}
const INAMES = ${json(model.order.map((iface) => iface.name))}
const avail = new Uint8Array(P.length)
for (let i = 0; i < P.length; i++) {
  let ok = 1
  for (let cur = i; cur !== -1; cur = P[cur]) {
    if (I[INAMES[cur]] === undefined) { ok = 0; break }
  }
  avail[i] = ok
}
const B = new Array(P.length)
const ensure = (index) => {
  const existing = C[index]
  if (existing !== undefined) return existing
  const build = B[index]
  if (build === undefined || avail[index] === 0) return undefined
  B[index] = undefined
  const parent = P[index]
  if (parent !== -1 && ensure(parent) === undefined) return undefined
  const cls = C[index] = build()
  const own = R.unforgeable[index]
  const inherited = parent === -1 ? undefined : R.unforgeable[parent]
  if (inherited !== undefined) {
    R.unforgeable[index] = own === undefined
      ? inherited
      : Object.defineProperties(Object.create(null), {
          ...Object.getOwnPropertyDescriptors(inherited),
          ...Object.getOwnPropertyDescriptors(own),
        })
  }
  const unforgeable = R.unforgeable[index]
  if (unforgeable !== undefined) {
    const descriptors = Object.getOwnPropertyDescriptors(unforgeable)
    R.unforgeableDescriptors[index] = descriptors
    R.unforgeableEntries[index] = Object.entries(descriptors)
  }
  return cls
}
${body}
${callbackObjects}
${emitNamespaces()}
R.ensureClass = ensure
R.materializeAll = () => {
  for (let i = 0; i < B.length; i++) ensure(i)
  for (const [name, get] of Object.entries(L)) {
    if (R.exposed[name] === undefined) R.exposed[name] = get()
  }
}
${eagerInterfaces.map((index) => `ensure(${index})`).join('\n')}
return R
})`;

const names = model.order.map((iface) => iface.name);
const ids = `export const IFACE = {
${model.order.map((iface) => `  ${iface.name}: ${iface.index},`).join('\n')}
} as const

export const END: readonly number[] = ${json(model.order.map((iface) => iface.end))}

export const NAMES: readonly string[] = ${json(names)}

export const PARENT: readonly number[] = ${json(model.order.map((iface) => (iface.inheritance === null ? -1 : model.interfaces.get(iface.inheritance)!.index)))}

export const ATTRIBUTES: Readonly<Record<string, readonly string[]>> = ${json(
  Object.fromEntries(
    model.order.map((iface) => [
      iface.name,
      [
        ...new Set(
          iface.members
            .filter((member) => member.type === 'attribute' && member.special !== 'static')
            .map((member) => (member as W.AttributeMemberType).name),
        ),
      ],
    ]),
  ),
)}
`;

const css = parseCssData(readFileSync(new URL('../node_modules/@webref/css/css.json', import.meta.url), 'utf8'));
const cssProperties = css.properties
  .filter((property) => property.styleDeclaration !== undefined)
  .map((property) => [
    property.name,
    property.inherited === 'yes',
    typeof property.initial === 'string' ? property.initial : '',
    property.longhands ?? [],
    property.styleDeclaration,
    property.legacyAliasOf ?? '',
  ]);
const cssModule = `export type CSSProperty = readonly [name: string, inherited: boolean, initial: string, longhands: readonly string[], names: readonly string[], aliasOf: string]

export const CSS_PROPERTIES: readonly CSSProperty[] = ${json(cssProperties)}
`;

const output = new URL('../src-js/generated/', import.meta.url);
mkdirSync(output, { recursive: true });
writeFileSync(
  new URL('interfaces.ts', output),
  `export default ${json(script)}\nexport const hash = ${json(createHash('sha256').update(script).digest('hex').slice(0, 16))}\n`,
);
writeFileSync(new URL('ids.ts', output), ids);
writeFileSync(new URL('css.ts', output), cssModule);
console.log(`generated ${model.order.length} interfaces, ${helperCount} helpers, ${script.length} bytes`);
