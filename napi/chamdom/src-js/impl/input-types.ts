import { domException } from '../errors';
import { binding } from '../native';
import { wrap } from '../wrap';
import { getAttributeValue } from './element';
import { fire } from './events';
import { asciiLowercase } from './node';
import { parseFloatingPoint } from './reflect';
import { inputValue, isHTML, setInputValue } from './forms';
import type { NumericInput, ValueMode } from '../types/html';
import type { Realm } from '../types/realm';

const INPUT_TYPES = new Set([
  'hidden',
  'text',
  'search',
  'tel',
  'url',
  'email',
  'password',
  'date',
  'month',
  'week',
  'time',
  'datetime-local',
  'number',
  'range',
  'color',
  'checkbox',
  'radio',
  'file',
  'submit',
  'image',
  'reset',
  'button',
]);

const typeState = (value: string | null): string => {
  const lowered = asciiLowercase(value ?? '');
  return INPUT_TYPES.has(lowered) ? lowered : 'text';
};

export const inputType = (id: number): string => typeState(getAttributeValue(id, 'type'));

export const valueMode = (type: string): ValueMode => {
  switch (type) {
    case 'hidden':
    case 'submit':
    case 'image':
    case 'reset':
    case 'button':
      return 'default';
    case 'checkbox':
    case 'radio':
      return 'default/on';
    case 'file':
      return 'filename';
    default:
      return 'value';
  }
};

export const SELECTION_TYPES = new Set(['text', 'search', 'url', 'tel', 'password']);

const stripNewlines = (value: string): string => value.replace(/[\r\n]/g, '');

const stripWhitespace = (value: string): string => value.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');

const DAY = 86400000;

const WEEK = 7 * DAY;

export const utcDate = (year: number, month: number, day: number): number => {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  return date.getTime();
};

const daysInMonth = (year: number, month: number): number =>
  month === 2
    ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
      ? 29
      : 28
    : [4, 6, 9, 11].includes(month)
      ? 30
      : 31;

const firstWeek = (year: number): number => {
  const january4 = utcDate(year, 0, 4);
  return january4 - ((new Date(january4).getUTCDay() + 6) % 7) * DAY;
};

const finite = (value: number): number | null => (Number.isFinite(value) ? value : null);

const parseDate = (value: string): number | null => {
  const match = /^(\d{4,})-(\d\d)-(\d\d)$/.exec(value);
  const [year, month, day] = match === null ? [0, 0, 0] : [Number(match[1]), Number(match[2]), Number(match[3])];
  return year > 0 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
    ? finite(utcDate(year, month - 1, day))
    : null;
};

const parseMonth = (value: string): number | null => {
  const match = /^(\d{4,})-(\d\d)$/.exec(value);
  const [year, month] = match === null ? [0, 0] : [Number(match[1]), Number(match[2])];
  return year > 0 && month >= 1 && month <= 12 ? (year - 1970) * 12 + month - 1 : null;
};

const parseWeek = (value: string): number | null => {
  const match = /^(\d{4,})-W(\d\d)$/.exec(value);
  const [year, week] = match === null ? [0, 0] : [Number(match[1]), Number(match[2])];
  return year > 0 && week >= 1 && week <= (firstWeek(year + 1) - firstWeek(year)) / WEEK
    ? finite(firstWeek(year) + (week - 1) * WEEK)
    : null;
};

const parseTime = (value: string): number | null => {
  const match = /^(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?$/.exec(value);
  if (match === null) {
    return null;
  }
  const [hours, minutes, seconds] = [Number(match[1]), Number(match[2]), Number(match[3] ?? '0')];
  return hours < 24 && minutes < 60 && seconds < 60
    ? ((hours * 60 + minutes) * 60 + seconds) * 1000 + Number((match[4] ?? '').padEnd(3, '0'))
    : null;
};

const parseDateTime = (value: string): number | null => {
  const match = /^(\d{4,}-\d\d-\d\d)[T ](.*)$/.exec(value);
  const date = match === null ? null : parseDate(match[1]);
  const time = match === null ? null : parseTime(match[2]);
  return date === null || time === null ? null : date + time;
};

const pad = (value: number, length = 2): string => `${value}`.padStart(length, '0');

const formatDate = (value: number): string => {
  const date = new Date(Math.floor(value));
  const year = date.getUTCFullYear();
  return year > 0 ? `${pad(year, 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` : '';
};

const formatMonth = (value: number): string => {
  const months = Math.floor(value);
  const year = Math.floor(months / 12) + 1970;
  return year > 0 ? `${pad(year, 4)}-${pad(months - (year - 1970) * 12 + 1)}` : '';
};

const formatWeek = (value: number): string => {
  const day = Math.floor(value / DAY) * DAY;
  const monday = day - ((new Date(day).getUTCDay() + 6) % 7) * DAY;
  const year = new Date(monday + 3 * DAY).getUTCFullYear();
  return year > 0 ? `${pad(year, 4)}-W${pad((monday - firstWeek(year)) / WEEK + 1)}` : '';
};

const formatTime = (value: number): string => {
  const time = ((Math.floor(value) % DAY) + DAY) % DAY;
  const clock = `${pad(Math.floor(time / 3600000))}:${pad(Math.floor(time / 60000) % 60)}`;
  const seconds = Math.floor(time / 1000) % 60;
  const millis = time % 1000;
  if (seconds === 0 && millis === 0) {
    return clock;
  }
  return `${clock}:${pad(seconds)}${millis === 0 ? '' : `.${pad(millis, 3).replace(/0+$/, '')}`}`;
};

const formatDateTime = (value: number): string => {
  const date = formatDate(value);
  return date === '' ? '' : `${date}T${formatTime(value)}`;
};

const formatNumber = (value: number): string => `${value}`;

export const NUMERIC_INPUTS: Record<string, NumericInput | undefined> = {
  date: { parse: parseDate, format: formatDate, step: 1, scale: DAY, base: 0 },
  month: { parse: parseMonth, format: formatMonth, step: 1, scale: 1, base: 0 },
  week: { parse: parseWeek, format: formatWeek, step: 1, scale: WEEK, base: -259200000 },
  time: { parse: parseTime, format: formatTime, step: 60, scale: 1000, base: 0 },
  'datetime-local': { parse: parseDateTime, format: formatDateTime, step: 60, scale: 1000, base: 0 },
  number: { parse: parseFloatingPoint, format: formatNumber, step: 1, scale: 1, base: 0 },
  range: { parse: parseFloatingPoint, format: formatNumber, step: 1, scale: 1, base: 0 },
};

export const DATE_INPUTS = new Set(['date', 'month', 'week', 'time']);

const decimals = (...values: number[]): [bigint[], number] => {
  const parts = values.map((value) => {
    const [mantissa, exponent = '0'] = `${value}`.split('e');
    const [whole, fraction = ''] = mantissa.split('.');
    return [BigInt(whole + fraction), Number(exponent) - fraction.length] as const;
  });
  const scale = Math.min(...parts.map(([, exponent]) => exponent));
  return [parts.map(([digits, exponent]) => digits * 10n ** BigInt(exponent - scale)), scale];
};

const fromDecimal = (digits: bigint, scale: number): number => Number(`${digits}e${scale}`);

export const isStepAligned = (value: number, base: number, step: number): boolean => {
  const [[digits, baseDigits, stepDigits]] = decimals(value, base, step);
  return (digits - baseDigits) % stepDigits === 0n;
};

const alignToStep = (value: number, base: number, step: number, up: boolean): number => {
  const [[digits, baseDigits, stepDigits], scale] = decimals(value, base, step);
  const offset = digits - baseDigits;
  let steps = offset / stepDigits;
  if (steps * stepDigits !== offset && offset > 0n === up) {
    steps += up ? 1n : -1n;
  }
  return fromDecimal(steps * stepDigits + baseDigits, scale);
};

const addSteps = (value: number, step: number, count: number): number => {
  const [[digits, stepDigits], scale] = decimals(value, step);
  return fromDecimal(digits + stepDigits * BigInt(count), scale);
};

const numberAttributeOf = (id: number, input: NumericInput, name: string): number | null => {
  const value = getAttributeValue(id, name);
  return value === null ? null : input.parse(value);
};

export const inputLimits = (id: number, type: string, input: NumericInput): [number | null, number | null] => {
  const min = numberAttributeOf(id, input, 'min');
  const max = numberAttributeOf(id, input, 'max');
  if (type === 'range') {
    return [min ?? 0, Math.max(max ?? 100, min ?? 0)];
  }
  return [min, max];
};

export const allowedStep = (id: number, input: NumericInput): number | null => {
  const step = getAttributeValue(id, 'step');
  if (step !== null && asciiLowercase(step) === 'any') {
    return null;
  }
  const parsed = step === null ? null : parseFloatingPoint(step);
  const [[digits], scale] = decimals(parsed !== null && parsed > 0 ? parsed : input.step);
  return fromDecimal(digits * BigInt(input.scale), scale);
};

export const stepBase = (id: number, input: NumericInput): number =>
  numberAttributeOf(id, input, 'min') ?? numberAttributeOf(id, input, 'value') ?? input.base;

const VALID_FLOAT = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/;

const rangeValue = (id: number, value: string): string => {
  const input = NUMERIC_INPUTS.range!;
  const [min, max] = inputLimits(id, 'range', input) as [number, number];
  const parsed = VALID_FLOAT.test(value) ? parseFloatingPoint(value) : null;
  let number = Math.min(Math.max(parsed ?? min + (max - min) / 2, min), max);
  const step = allowedStep(id, input);
  const base = stepBase(id, input);
  if (step !== null && !isStepAligned(number, base, step)) {
    const target = number;
    const candidates = [alignToStep(target, base, step, true), alignToStep(target, base, step, false)].filter(
      (candidate) => candidate >= min && candidate <= max,
    );
    candidates.sort((a, b) => Math.abs(a - target) - Math.abs(b - target));
    number = candidates[0] ?? number;
  }
  return formatNumber(number);
};

export const sanitize = (type: string, value: string, id: number): string => {
  switch (type) {
    case 'text':
    case 'search':
    case 'tel':
    case 'password':
      return stripNewlines(value);
    case 'url':
      return stripWhitespace(stripNewlines(value));
    case 'email':
      if (getAttributeValue(id, 'multiple') !== null) {
        return value
          .split(',')
          .map((part) => stripWhitespace(part))
          .join(',');
      }
      return stripWhitespace(stripNewlines(value));
    case 'number':
      return VALID_FLOAT.test(value) && Number.isFinite(Number(value)) ? value : '';
    case 'range':
      return rangeValue(id, value);
    case 'color':
      return binding.colorWellValue(
        value,
        getAttributeValue(id, 'alpha') !== null,
        asciiLowercase(getAttributeValue(id, 'colorspace') ?? '') === 'display-p3',
      );
    case 'date':
    case 'month':
    case 'week':
    case 'time':
      return NUMERIC_INPUTS[type]!.parse(value) === null ? '' : value;
    case 'datetime-local': {
      const parsed = parseDateTime(value);
      return parsed === null ? '' : formatDateTime(parsed);
    }
    default:
      return value;
  }
};

export const isSteppable = (id: number): boolean => isHTML(id, 'input') && NUMERIC_INPUTS[inputType(id)] !== undefined;

export const stepControl = (R: Realm, id: number, up: boolean): void => {
  const before = inputValue(id);
  try {
    stepBy(R, id, 1, up);
  } catch {
    return;
  }
  if (inputValue(id) !== before) {
    fire(R, wrap(id)!, 'input', { bubbles: true, composed: true });
    fire(R, wrap(id)!, 'change', { bubbles: true });
  }
};

export const stepBy = (R: Realm, id: number, n: number, up: boolean): void => {
  const type = inputType(id);
  const input = NUMERIC_INPUTS[type];
  if (input === undefined) {
    throw domException(R, 'InvalidStateError', 'This input element does not support stepping.');
  }
  const step = allowedStep(id, input);
  if (step === null) {
    throw domException(R, 'InvalidStateError', 'The step attribute is "any".');
  }
  const base = stepBase(id, input);
  const [min, max] = inputLimits(id, type, input);
  if (min !== null && max !== null && alignToStep(min, base, step, true) > max) {
    return;
  }
  const before = input.parse(inputValue(id)) ?? 0;
  let value = isStepAligned(before, base, step)
    ? addSteps(before, step, up ? n : -n)
    : alignToStep(before, base, step, up);
  if (min !== null && value < min) {
    value = alignToStep(min, base, step, true);
  }
  if (max !== null && value > max) {
    value = alignToStep(max, base, step, false);
  }
  if (up ? value < before : value > before) {
    return;
  }
  setInputValue(R, id, input.format(value));
};
