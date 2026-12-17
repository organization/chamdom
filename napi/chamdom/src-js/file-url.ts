import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FileUrlAccess } from './types/realm';

const isWithinRoot = (rootReal: string, targetReal: string): boolean => {
  const rel = relative(rootReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const isLocalFileUrl = (url: URL): boolean =>
  url.protocol === 'file:' && (url.hostname === '' || url.hostname === 'localhost');

const isAllowedOriginUrl = (documentUrl: string | undefined): boolean => {
  if (documentUrl === undefined) {
    return false;
  }
  try {
    return new URL(documentUrl).protocol === 'file:';
  } catch {
    return false;
  }
};

const localPath = (url: URL): string | null => {
  if (!isLocalFileUrl(url)) {
    return null;
  }
  try {
    return fileURLToPath(url);
  } catch {
    return null;
  }
};

export const resolveAllowedFilePathSync = (
  url: URL,
  access: FileUrlAccess | undefined,
  documentUrl: string | undefined,
): string | null => {
  if (access === undefined || access === false || access === '' || !isAllowedOriginUrl(documentUrl)) {
    return null;
  }
  const path = localPath(url);
  if (path === null) {
    return null;
  }
  if (access === true) {
    return path;
  }
  try {
    const rootReal = realpathSync(access);
    const targetReal = realpathSync(path);
    return isWithinRoot(rootReal, targetReal) ? targetReal : null;
  } catch {
    return null;
  }
};

export const resolveAllowedFilePath = async (
  url: URL,
  access: FileUrlAccess | undefined,
  documentUrl: string | undefined,
): Promise<string | null> => {
  if (access === undefined || access === false || access === '' || !isAllowedOriginUrl(documentUrl)) {
    return null;
  }
  const path = localPath(url);
  if (path === null) {
    return null;
  }
  if (access === true) {
    return path;
  }
  try {
    const [rootReal, targetReal] = await Promise.all([realpath(access), realpath(path)]);
    return isWithinRoot(rootReal, targetReal) ? targetReal : null;
  } catch {
    return null;
  }
};
