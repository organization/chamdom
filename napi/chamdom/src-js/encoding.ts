const NAMES: Record<string, string> = {
  big5: 'Big5',
  gbk: 'GBK',
  ibm866: 'IBM866',
  shift_jis: 'Shift_JIS',
}

function encodingName(label: string): string | undefined {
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

function prescan(head: string, xml: boolean): string | undefined {
  if (xml) {
    const declared = /^<\?xml[^>]*\sencoding\s*=\s*["']([^"']+)["']/.exec(head)?.[1]
    return declared === undefined ? undefined : encodingName(declared)
  }
  for (const [, attributes] of head.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<meta[\s/]([^>]*)/gi)) {
    const label = /charset\s*=\s*["']?\s*([^\s"';/>]+)/i.exec(attributes)?.[1]
    const encoding = label === undefined ? undefined : encodingName(label)
    if (encoding !== undefined) {
      return encoding.startsWith('UTF-16') ? 'UTF-8' : encoding === 'x-user-defined' ? 'windows-1252' : encoding
    }
  }
  return undefined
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

export function decode(bytes: Uint8Array, contentType: string, xml: boolean): { text: string; encoding: string } {
  const transport = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType)?.[1]
  const encoding =
    bomEncoding(bytes) ??
    (transport === undefined ? undefined : encodingName(transport)) ??
    (xml ? xmlUTF16(bytes) : undefined) ??
    prescan(new TextDecoder('windows-1252').decode(bytes.subarray(0, 1024)), xml) ??
    (xml ? 'UTF-8' : 'windows-1252')
  return { text: new TextDecoder(encoding).decode(bytes), encoding }
}
