import { parseFlexibleDate } from '../utils/dateValue';
import { monthPair, setMonthRange, clearPicker } from './monthRange';

export function calendarMonth(raw: string): string {
  const date = parseFlexibleDate(raw);
  if (!date?.month) return '';
  if (date.day && date.day > new Date(date.year, date.month, 0).getDate()) return '';
  return date.year + '-' + String(date.month).padStart(2, '0');
}

export const isPresent = (value: string) => /^(至今|现在|目前|present|now|current)$/i.test(value.trim());

export function normalizedPeriod(start: string, end: string) {
  const from = calendarMonth(start);
  const to = isPresent(end) ? '至今' : calendarMonth(end);
  return from && to && (to === '至今' || from <= to) ? [from, to] : undefined;
}

export function campusPair(element: Element) {
  if (typeof location === 'undefined') return;
  const ali = monthPair(element);
  if (ali) return ali;
  const byte = location.hostname === 'jobs.bytedance.com';
  const mt = location.hostname === 'zhaopin.meituan.com';
  if (!byte && !mt) return;
  const container = element.closest(byte
    ? '[data-form-field-id="start_end_time"], [data-form-field-name="start_end_time"], [data-form-field-i18n-name="起止时间"]'
    : '.work_experience_edit .modal_form');
  if (!container) return;
  const pair = Array.from(container.querySelectorAll<HTMLInputElement>(byte
    ? 'input:not([type=hidden],[type=checkbox],[type=radio])'
    : 'input[placeholder="在开始时间"], input[placeholder="结束时间"]'));
  if (pair.length === 2 && pair.includes(element as HTMLInputElement)) return pair;
}

// “至今”必须在同一组日期内，且不能是声明或其他开关。
export function presentCheckbox(pair: HTMLInputElement[]) {
  let root = pair[0].parentElement;
  for (let depth = 0; root && root !== document.body && depth < 9; depth++, root = root.parentElement) {
    if (!root.contains(pair[1])) continue;
    if (root.querySelectorAll('input[placeholder="起始日期"],input[placeholder="在开始时间"]').length !== 1) return;
    const choices = Array.from(root.querySelectorAll<HTMLInputElement>('input[type=checkbox]'))
      .filter(box => box.closest('label')?.textContent?.replace(/[\s\uE000-\uF8FF]/g, '') === '至今');
    if (choices.length) return choices.length === 1 ? choices[0] : undefined;
  }
}

const shown = (node: HTMLElement) => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden';
const pause = () => new Promise(resolve => setTimeout(resolve, 50));
async function wait<T>(read: () => T) {
  for (let i = 0; i < 16; i++) {
    const value = read();
    if (value) return value;
    await pause();
  }
  return read();
}

function unique(root: ParentNode, selector: string, text?: string) {
  const found = Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(node =>
    shown(node) && (!text || node.textContent?.trim() === text)
    && !node.closest('a[href],button[type=submit],button[type=reset],[aria-disabled=true],:disabled,[class*="cell-disabled"]'));
  if (found.length === 1) return found[0];
}

async function pick(input: HTMLInputElement, value: string) {
  if (!input.isConnected || input.disabled || input.value) return false;
  const byte = location.hostname === 'jobs.bytedance.com';
  const mt = location.hostname === 'zhaopin.meituan.com';
  if (!byte && !mt) return false;
  const selector = byte ? '.throne-biz-date-range-picker-panel' : '.mtd-month-calendar-content.active';
  if (document.querySelectorAll(selector).length && !await wait(() =>
    !Array.from(document.querySelectorAll<HTMLElement>(selector)).some(shown))) return false;
  input.click();
  const panel = await wait(() => unique(document, selector));
  if (!panel) return false;
  try {
    if (value === '至今') {
      const today = byte && unique(panel, '.ud__picker__footer__extra .throne-biz-date-range-picker-cell', '至今');
      if (!today) return false;
      today.click();
      return await wait(() => isPresent(input.value));
    }
    const [year, month] = value.split('-');
    const header = byte ? '.ud__picker-panel-header-btn'
      : '.mtd-month-calendar-year-btn';
    const yearText = year + '年';
    const yearButton = Array.from(panel.querySelectorAll<HTMLElement>(header))
      .find(b => shown(b) && /^\d{4}年?$/.test(b.textContent?.trim() || '') && !b.closest('button:not([type=button])'));
    if (!yearButton) return false;
    if (yearButton.textContent?.trim() !== yearText) {
      yearButton.click();
      const yearOption = await wait(() => unique(panel, '.ud__picker__cell__inner,.mtd-year-panel-list-data', year));
      if (!yearOption) return false;
      yearOption.click();
      if (!await wait(() => unique(panel, header, yearText))) return false;
    }
    const target = await wait(() => unique(panel, '.ud__picker-month-panel-cell .ud__picker__cell__inner,.mtd-month-panel-list-data',
      (byte ? month : Number(month)) + '月'));
    if (!target || input.value) return false;
    target.click();
    return await wait(() => calendarMonth(input.value) === value);
  } finally {
    if (shown(panel)) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }
}

export async function fillCampusPeriod(pair: HTMLInputElement[], values: string[], box?: HTMLInputElement) {
  const [start, end] = pair;
  if (pair.length !== 2 || pair.some(input => !input.isConnected || input.disabled || input.value)) return false;
  const normalized = normalizedPeriod(values[0], values[1]);
  if (!normalized) return false;
  const [from, to] = normalized;
  const ali = location.hostname === 'campus-talent.alibaba.com';
  if (ali && to !== '至今') return setMonthRange(pair, normalized);
  if (to === '至今' && location.hostname !== 'jobs.bytedance.com') {
    if (!box || box.checked || box.disabled || !box.isConnected) return false;
    box.click();
    await pause();
    if (!box.checked) return false;
    try {
      return (ali ? await setMonthRange(pair, normalized, box) : await pick(start, from))
        && box.checked && box.isConnected;
    } finally {
      if (ali && start.isConnected && !end.value && calendarMonth(start.value) === from && !box.checked) {
        await clearPicker(start);
      }
      if (box.isConnected && box.checked && !start.value) box.click();
    }
  }
  // 第一个日期未被页面接受时，不继续写第二个。
  if (!await pick(start, from) || !await pick(end, to)) return false;
  return calendarMonth(start.value) === from && (to === '至今' ? isPresent(end.value) : calendarMonth(end.value) === to);
}
