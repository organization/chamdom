const NAMES: Record<string, string> = {
  big5: 'Big5',
  gbk: 'GBK',
  ibm866: 'IBM866',
  shift_jis: 'Shift_JIS',
}

const REPLACEMENT_LABELS = new Set([
  'csiso2022kr',
  'hz-gb-2312',
  'iso-2022-cn',
  'iso-2022-cn-ext',
  'iso-2022-kr',
  'replacement',
])

export function encodingName(label: string): string | undefined {
  if (REPLACEMENT_LABELS.has(label.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').toLowerCase())) {
    return 'replacement'
  }
  let encoding: string
  try {
    encoding = new TextDecoder(label.trim()).encoding
  } catch {
    return undefined
  }
  if (encoding in NAMES) {
    return NAMES[encoding]
  }
  return /^(windows-|x-|macintosh|gb18030|replacement)/.test(encoding) ? encoding : encoding.toUpperCase()
}

function bomEncoding(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return 'UTF-8'
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return 'UTF-16BE'
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return 'UTF-16LE'
  }
  return undefined
}

function xmlUTF16(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0x3c && bytes[1] === 0 && bytes[2] === 0x3f && bytes[3] === 0) {
    return 'UTF-16LE'
  }
  if (bytes[0] === 0 && bytes[1] === 0x3c && bytes[2] === 0 && bytes[3] === 0x3f) {
    return 'UTF-16BE'
  }
  return undefined
}

function prescanXML(head: string): string | undefined {
  const declared = /^<\?xml[^>]*\sencoding\s*=\s*["']([^"']+)["']/.exec(head)?.[1]
  return declared === undefined ? undefined : encodingName(declared)
}

const END = Symbol('end')

const isSpace = (byte: number): boolean =>
  byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20

const lower = (byte: number): string => String.fromCharCode(byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte)

const startsWith = (bytes: Uint8Array, at: number, prefix: number[]): boolean =>
  prefix.every((byte, index) => bytes[at + index] === byte)

function metaEncoding(value: string): string | undefined {
  for (let position = 0; ;) {
    const found = value.indexOf('charset', position)
    if (found === -1) {
      return undefined
    }
    let index = found + 7
    while (/[\t\n\f\r ]/.test(value[index] ?? '')) {
      index++
    }
    if (value[index] !== '=') {
      position = index
      continue
    }
    index++
    while (/[\t\n\f\r ]/.test(value[index] ?? '')) {
      index++
    }
    const quote = value[index]
    if (quote === '"' || quote === "'") {
      const close = value.indexOf(quote, index + 1)
      return close === -1 ? undefined : encodingName(value.slice(index + 1, close))
    }
    return quote === undefined ? undefined : encodingName(/^[^\t\n\f\r ;]*/.exec(value.slice(index))![0])
  }
}

function xmlDeclarationEncoding(bytes: Uint8Array): string | undefined {
  const end = bytes.indexOf(0x3e)
  if (!startsWith(bytes, 0, [0x3c, 0x3f, 0x78, 0x6d, 0x6c]) || end === -1) {
    return undefined
  }
  const declaration = new TextDecoder('latin1').decode(bytes.subarray(0, end))
  const found = declaration.indexOf('encoding')
  if (found === -1) {
    return undefined
  }
  let index = found + 8
  while (declaration.charCodeAt(index) <= 0x20) {
    index++
  }
  if (declaration[index] !== '=') {
    return undefined
  }
  index++
  while (declaration.charCodeAt(index) <= 0x20) {
    index++
  }
  const quote = declaration[index]
  const close = quote === '"' || quote === "'" ? declaration.indexOf(quote, index + 1) : -1
  const label = close === -1 ? '' : declaration.slice(index + 1, close)
  if (label === '' || [...label].some((character) => character.charCodeAt(0) <= 0x20)) {
    return undefined
  }
  const encoding = encodingName(label)
  return encoding?.startsWith('UTF-16') ? 'UTF-8' : encoding
}

function prescan(bytes: Uint8Array): string | undefined {
  if (startsWith(bytes, 0, [0x3c, 0, 0x3f, 0, 0x78, 0])) {
    return 'UTF-16LE'
  }
  if (startsWith(bytes, 0, [0, 0x3c, 0, 0x3f, 0, 0x78])) {
    return 'UTF-16BE'
  }
  const limit = Math.min(bytes.length, 1024)
  const at = (index: number): number => {
    if (index >= limit) {
      throw END
    }
    return bytes[index]
  }
  let position = 0
  const attribute = (): [string, string] | null => {
    while (isSpace(at(position)) || at(position) === 0x2f) {
      position++
    }
    if (at(position) === 0x3e) {
      return null
    }
    let name = ''
    for (; ; position++) {
      const byte = at(position)
      if (byte === 0x3d && name !== '') {
        position++
        break
      }
      if (isSpace(byte)) {
        while (isSpace(at(position))) {
          position++
        }
        if (at(position) !== 0x3d) {
          return [name, '']
        }
        position++
        break
      }
      if (byte === 0x2f || byte === 0x3e) {
        return [name, '']
      }
      name += lower(byte)
    }
    while (isSpace(at(position))) {
      position++
    }
    let value = ''
    const quote = at(position)
    if (quote === 0x22 || quote === 0x27) {
      for (position++; at(position) !== quote; position++) {
        value += lower(at(position))
      }
      position++
      return [name, value]
    }
    for (; !isSpace(at(position)) && at(position) !== 0x3e; position++) {
      value += lower(at(position))
    }
    return [name, value]
  }
  try {
    for (; ; position++) {
      if (at(position) !== 0x3c) {
        continue
      }
      const next = bytes[position + 1]
      if (startsWith(bytes, position + 1, [0x21, 0x2d, 0x2d])) {
        position += 2
        while (!(at(position) === 0x2d && at(position + 1) === 0x2d && at(position + 2) === 0x3e)) {
          position++
        }
        position += 2
      } else if (
        /^meta[\t\n\f\r /]$/i.test(String.fromCharCode(...bytes.subarray(position + 1, position + 6))) &&
        position + 5 < limit
      ) {
        position += 5
        const seen = new Set<string>()
        let gotPragma = false
        let needPragma: boolean | null = null
        let charset: string | null | undefined = null
        for (let pair = attribute(); pair !== null; pair = attribute()) {
          const [name, value] = pair
          if (seen.has(name)) {
            continue
          }
          seen.add(name)
          if (name === 'http-equiv') {
            gotPragma ||= value === 'content-type'
          } else if (name === 'content') {
            const encoding = metaEncoding(value)
            if (encoding !== undefined && charset === null) {
              charset = encoding
              needPragma = true
            }
          } else if (name === 'charset') {
            charset = encodingName(value)
            needPragma = false
          }
        }
        if (needPragma !== null && (!needPragma || gotPragma) && typeof charset === 'string') {
          return charset.startsWith('UTF-16') ? 'UTF-8' : charset === 'x-user-defined' ? 'windows-1252' : charset
        }
      } else if (
        (next === 0x2f && /[A-Za-z]/.test(String.fromCharCode(bytes[position + 2] ?? 0))) ||
        /[A-Za-z]/.test(String.fromCharCode(next ?? 0))
      ) {
        while (!isSpace(at(position)) && at(position) !== 0x3e) {
          position++
        }
        while (attribute() !== null) {}
      } else if (next === 0x21 || next === 0x2f || next === 0x3f) {
        while (at(position) !== 0x3e) {
          position++
        }
      }
    }
  } catch (error) {
    if (error !== END) {
      throw error
    }
  }
  return xmlDeclarationEncoding(bytes)
}

export function toBytes(input: unknown): Uint8Array | undefined {
  if (input instanceof Uint8Array) {
    return input
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input)
  }
  return undefined
}

export function decode(
  bytes: Uint8Array,
  contentType: string,
  xml: boolean,
  parentEncoding?: string,
): { text: string; encoding: string } {
  const transport = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType)?.[1]
  const encoding =
    bomEncoding(bytes) ??
    (transport === undefined ? undefined : encodingName(transport)) ??
    (xml
      ? (xmlUTF16(bytes) ?? prescanXML(new TextDecoder('windows-1252').decode(bytes.subarray(0, 1024))) ?? 'UTF-8')
      : (prescan(bytes) ?? (parentEncoding?.startsWith('UTF-16') === false ? parentEncoding : 'windows-1252')))
  if (encoding === 'replacement') {
    return { text: bytes.length === 0 ? '' : '\uFFFD', encoding }
  }
  return { text: new TextDecoder(encoding).decode(bytes), encoding }
}
