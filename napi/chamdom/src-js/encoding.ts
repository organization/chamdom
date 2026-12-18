import { binding } from './native';
import type { Decoder } from './types/common';

export const encodingName = (label: string): string | undefined => binding.encodingForLabel(label) ?? undefined;

export const textDecoder = (encoding: string): Decoder => {
  try {
    return new TextDecoder(encoding);
  } catch {
    const chunks: Uint8Array[] = [];
    return {
      decode(bytes, options) {
        if (bytes !== undefined) {
          chunks.push(bytes);
        }
        return options?.stream === true ? '' : binding.decodeText(Buffer.concat(chunks.splice(0)), encoding);
      },
    };
  }
};

const bomEncoding = (bytes: Uint8Array): string | undefined => {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return 'UTF-8';
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return 'UTF-16BE';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return 'UTF-16LE';
  }
  return undefined;
};

const xmlUTF16 = (bytes: Uint8Array): string | undefined => {
  if (bytes[0] === 0x3c && bytes[1] === 0 && bytes[2] === 0x3f && bytes[3] === 0) {
    return 'UTF-16LE';
  }
  if (bytes[0] === 0 && bytes[1] === 0x3c && bytes[2] === 0 && bytes[3] === 0x3f) {
    return 'UTF-16BE';
  }
  return undefined;
};

const prescanXML = (head: string): string | undefined => {
  const declared = /^<\?xml[^>]*\sencoding\s*=\s*["']([^"']+)["']/.exec(head)?.[1];
  return declared === undefined ? undefined : encodingName(declared);
};

const startsWith = (bytes: Uint8Array, at: number, prefix: number[]): boolean =>
  prefix.every((byte, index) => bytes[at + index] === byte);

const xmlDeclarationEncoding = (bytes: Uint8Array): string | undefined => {
  const end = bytes.indexOf(0x3e);
  if (!startsWith(bytes, 0, [0x3c, 0x3f, 0x78, 0x6d, 0x6c]) || end === -1) {
    return undefined;
  }
  const declaration = new TextDecoder('latin1').decode(bytes.subarray(0, end));
  const found = declaration.indexOf('encoding');
  if (found === -1) {
    return undefined;
  }
  let index = found + 8;
  while (declaration.charCodeAt(index) <= 0x20) {
    index++;
  }
  if (declaration[index] !== '=') {
    return undefined;
  }
  index++;
  while (declaration.charCodeAt(index) <= 0x20) {
    index++;
  }
  const quote = declaration[index];
  const close = quote === '"' || quote === "'" ? declaration.indexOf(quote, index + 1) : -1;
  const label = close === -1 ? '' : declaration.slice(index + 1, close);
  if (label === '' || Array.from(label).some((character) => character.charCodeAt(0) <= 0x20)) {
    return undefined;
  }
  const encoding = encodingName(label);
  return encoding?.startsWith('UTF-16') ? 'UTF-8' : encoding;
};

const prescanSlice = (bytes: Uint8Array): string | undefined => {
  if (startsWith(bytes, 0, [0x3c, 0, 0x3f, 0, 0x78, 0])) {
    return 'UTF-16LE';
  }
  if (startsWith(bytes, 0, [0, 0x3c, 0, 0x3f, 0, 0x78])) {
    return 'UTF-16BE';
  }
  const label = binding.prescanMetaCharset(new TextDecoder('windows-1252').decode(bytes));
  const charset = label === null ? undefined : encodingName(label);
  if (charset !== undefined) {
    return charset.startsWith('UTF-16') ? 'UTF-8' : charset === 'x-user-defined' ? 'windows-1252' : charset;
  }
  return xmlDeclarationEncoding(bytes);
};

const prescan = (bytes: Uint8Array): string | undefined =>
  bytes.length > 1024 ? (prescanSlice(bytes.subarray(0, 1024)) ?? prescanSlice(bytes)) : prescanSlice(bytes);

export const toBytes = (input: unknown): Uint8Array | undefined => {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  return undefined;
};

export const decodeSubresource = (bytes: Uint8Array, contentType: string | undefined, fallback: string): string => {
  const transport = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType ?? '')?.[1];
  const encoding =
    bomEncoding(bytes) ?? (transport === undefined ? undefined : encodingName(transport)) ?? encodingName(fallback);
  if (encoding === 'replacement') {
    return bytes.length === 0 ? '' : '�';
  }
  return textDecoder(encoding ?? 'UTF-8').decode(bytes);
};

export const streamingEncoding = (head: Uint8Array, contentType: string): string | undefined => {
  const transport = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType)?.[1];
  const encoding =
    bomEncoding(head) ??
    (transport === undefined ? undefined : encodingName(transport)) ??
    prescan(head.subarray(0, 1024));
  return encoding === 'replacement' ? undefined : encoding;
};

export const sniffHtmlEncoding = (bytes: Uint8Array, contentType: string, parentEncoding?: string): string => {
  const transport = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType)?.[1];
  return (
    bomEncoding(bytes) ??
    (transport === undefined ? undefined : encodingName(transport)) ??
    prescan(bytes) ??
    (parentEncoding?.startsWith('UTF-16') === false ? parentEncoding : 'windows-1252')
  );
};

export const decodeWithEncoding = (bytes: Uint8Array, encoding: string): string => {
  if (encoding === 'replacement') {
    return bytes.length === 0 ? '' : '\uFFFD';
  }
  return textDecoder(encoding).decode(bytes);
};

export const decode = (
  bytes: Uint8Array,
  contentType: string,
  xml: boolean,
  parentEncoding?: string,
): { text: string; encoding: string } => {
  if (!xml) {
    const encoding = sniffHtmlEncoding(bytes, contentType, parentEncoding);
    return { text: decodeWithEncoding(bytes, encoding), encoding };
  }
  const transport = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType)?.[1];
  const encoding =
    bomEncoding(bytes) ??
    (transport === undefined ? undefined : encodingName(transport)) ??
    xmlUTF16(bytes) ??
    prescanXML(new TextDecoder('windows-1252').decode(bytes.subarray(0, 1024))) ??
    'UTF-8';
  return { text: decodeWithEncoding(bytes, encoding), encoding };
};
