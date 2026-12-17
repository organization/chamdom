import { type BlobPart, Blob as HostBlob } from 'node:buffer';

import { encodingName } from '../encoding';
import { binding } from '../native';
import { blobNameOf, hostBlobOf } from './file';
import type { FormEntry as Entry } from '../types/html';

const normalizeNewlines = (text: string): string => text.replace(/\r\n|\r|\n/g, '\r\n');

const encodeText = (text: string, encoding: string): Uint8Array =>
  encoding === 'UTF-8' ? new TextEncoder().encode(text) : binding.encodeText(text, encoding);

const pairs = (entries: Entry[]): [string, string][] =>
  entries.map(([name, value]) => [
    normalizeNewlines(name),
    normalizeNewlines(typeof value === 'string' ? value : blobNameOf(value)),
  ]);

const percentEncode = (text: string, encoding: string): string => {
  let result = '';
  for (const byte of encodeText(text, encoding)) {
    if (byte === 0x20) {
      result += '+';
    } else if (
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2a ||
      byte === 0x2d ||
      byte === 0x2e ||
      byte === 0x5f
    ) {
      result += String.fromCharCode(byte);
    } else {
      result += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return result;
};

export const urlencoded = (entries: Entry[], encoding: string): string =>
  pairs(entries)
    .map(([name, value]) => `${percentEncode(name, encoding)}=${percentEncode(value, encoding)}`)
    .join('&');

export const textPlain = (entries: Entry[], encoding: string): Uint8Array =>
  encodeText(
    pairs(entries)
      .map(([name, value]) => `${name}=${value}\r\n`)
      .join(''),
    encoding,
  );

const escapeQuoted = (text: string): string => text.replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/"/g, '%22');

export const formBoundary = (): string =>
  `----chamdomFormBoundary${process.getBuiltinModule('node:crypto').randomBytes(12).toString('hex')}`;

export const multipartBlob = (entries: Entry[], encoding: string, boundary: string): HostBlob => {
  const parts: BlobPart[] = [];
  const text = (value: string): number => parts.push(encodeText(value, encoding) as Uint8Array<ArrayBuffer>);
  for (const [name, value] of entries) {
    text(`--${boundary}\r\nContent-Disposition: form-data; name="${escapeQuoted(normalizeNewlines(name))}"`);
    if (typeof value === 'string') {
      text(`\r\n\r\n${normalizeNewlines(value)}\r\n`);
      continue;
    }
    const blob = hostBlobOf(value);
    text(
      `; filename="${escapeQuoted(blobNameOf(value))}"\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`,
    );
    parts.push(blob);
    text('\r\n');
  }
  text(`--${boundary}--\r\n`);
  return new HostBlob(parts);
};

export const multipart = async (
  entries: Entry[],
  encoding: string,
  boundary = formBoundary(),
): Promise<{ body: Uint8Array; boundary: string }> => {
  return { body: new Uint8Array(await multipartBlob(entries, encoding, boundary).arrayBuffer()), boundary };
};

export const outputEncoding = (label: string): string => {
  const encoding = encodingName(label);
  if (encoding === undefined) {
    return '';
  }
  return encoding === 'replacement' || encoding === 'UTF-16LE' || encoding === 'UTF-16BE' ? 'UTF-8' : encoding;
};
