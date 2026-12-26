import { calendarMonth, normalizedPeriod } from './campusDates';

export function isMihoyoResume(): boolean {
  return typeof location !== 'undefined' && location.origin === 'https://jobs.mihoyo.com'
    && location.pathname === '/' && /^#\/campus\/resume\/position\/edit\/\d+(?:\?.*)?$/.test(location.hash);
}

// 以本行的组合字段为边界。教育使用双月历，实习的两个单月历与“至今”共享一个表单项。
function period(element: Element) {
  if (!isMihoyoResume()) return;
  const education = element.closest('#resume-form-edu .ant-picker-range');
  const root = education || element.closest('#resume-form-intern [id^="practices_"][id$="_startDate|endDate|now"]');
  if (!root) return;
  const pair = Array.from(root.querySelectorAll<HTMLInputElement>('.ant-picker-input > input'));
  if (pair.length !== 2) return;
  const [start, end] = pair;
  if (education) {
    if (!/^educations_\d+_startDate\|endDate$/.test(start.id)
      || start.placeholder !== '就读时间' || end.placeholder !== '毕业时间') return;
    return { pair };
  }
  if (!/^practices_\d+_startDate\|endDate\|now$/.test(root.id)
    || start.placeholder !== '请填写开始时间' || end.placeholder !== '请填写结束时间') return;
  const boxes = root.querySelectorAll<HTMLInputElement>('input[type=radio]');
  if (boxes.length !== 1 || boxes[0].closest('label')?.textContent?.trim() !== '至今') return;
  return { pair, box: boxes[0] };
}

export function mihoyoPair(element: Element): HTMLInputElement[] | undefined {
  const group = period(element);
  if (group && (group.box === element || group.pair.includes(element as HTMLInputElement))) return group.pair;
}

export function mihoyoPresent(pair: HTMLInputElement[]): HTMLInputElement | undefined {
  const group = pair.length === 2 && period(pair[0]);
  if (group && group.pair.every((input, i) => input === pair[i])) return group.box;
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 20; i++) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  return check();
}

function popups() {
  return Array.from(document.querySelectorAll<HTMLElement>('.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)'))
    .filter(node => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden');
}

function years(panel: HTMLElement) {
  return Array.from(panel.querySelectorAll('.ant-picker-month-panel .ant-picker-year-btn'),
    button => Number(button.textContent?.trim().match(/^(\d{4})年?$/)?.[1]));
}

// 翻年只点当前月历两侧的按钮，目标月必须由完整年月唯一确定，不能只匹配“9月”。
async function pick(panel: HTMLElement, input: HTMLInputElement, value: string, valid: () => boolean) {
  const year = Number(value.slice(0, 4));
  for (let step = 0; step <= 30; step++) {
    const open = popups();
    if (!valid() || document.activeElement !== input || open.length !== 1 || open[0] !== panel) return false;
    const shown = years(panel);
    if (!shown.length || shown.some((y, i) => y !== shown[0] + i)) return false;
    if (shown.includes(year)) {
      const cells = panel.querySelectorAll<HTMLElement>(
        `.ant-picker-month-panel td.ant-picker-cell-in-view[title="${value}"]`);
      if (cells.length !== 1 || !cells[0].getClientRects().length
        || cells[0].closest('a, button, [aria-disabled=true], .ant-picker-cell-disabled')) return false;
      cells[0].click();
      return waitFor(() => calendarMonth(input.value) === value);
    }
    const backwards = year < shown[0];
    const side = backwards ? 'prev' : 'next';
    const buttons = panel.querySelectorAll<HTMLButtonElement>(`button.ant-picker-header-super-${side}-btn[type=button]`);
    const button = buttons[backwards ? 0 : buttons.length - 1];
    if (!button || button.disabled || button.closest('a, [aria-disabled=true]')
      || !button.getClientRects().length || getComputedStyle(button).visibility === 'hidden') return false;
    button.click();
    if (!await waitFor(() => years(panel)[0] === shown[0] + (backwards ? -1 : 1))) return false;
  }
  return false;
}

async function selectMonths(inputs: HTMLInputElement[], months: string[], valid: (index: number) => boolean) {
  if (!valid(0) || !await waitFor(() => !popups().length) || !valid(0)) return false;
  inputs[0].focus({ preventScroll: true });
  if (!valid(0)) return false;
  inputs[0].click();
  try {
    if (!await waitFor(() => popups().length === 1)) return false;
    const panel = popups()[0];
    if (panel.classList.contains('ant-picker-dropdown-range') !== (inputs.length === 2)) return false;
    for (const [i, input] of inputs.entries()) {
      if (!await waitFor(() => document.activeElement === input && years(panel).length === inputs.length)
        || !await pick(panel, input, months[i], () => valid(i))) return false;
    }
    // RangePicker 首次选择就会暂显值，必须等第二端提交并关闭弹层。
    if (!await waitFor(() => !popups().length)) return false;
  } finally {
    const active = inputs.find(input => document.activeElement === input);
    if (active && popups().length) active.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    active?.blur();
  }
  await new Promise(resolve => setTimeout(resolve, 40));
  return inputs.every((input, i) => input.isConnected && calendarMonth(input.value) === months[i]);
}

function samePair(pair: HTMLInputElement[]) {
  const current = pair.length === 2 && mihoyoPair(pair[0]);
  return !!current && current.every((input, i) => input.isConnected && input === pair[i]);
}

async function clear(input: HTMLInputElement) {
  const icon = input.closest('.ant-picker')?.querySelector<HTMLElement>('.ant-picker-clear');
  if (!icon || icon.closest('a, :disabled, button:not([type=button]), [aria-disabled=true]')) return false;
  icon.click();
  return waitFor(() => !input.value);
}

export async function fillMihoyoPeriod(pair: HTMLInputElement[], values: string[], box?: HTMLInputElement) {
  if (!samePair(pair) || values.length !== 2) return false;
  const months = normalizedPeriod(values[0], values[1]);
  const present = mihoyoPresent(pair);
  if (!months || present?.checked || (months[1] === '至今' && (!box || box !== present || box.disabled))) return false;
  const [start, end] = pair;
  const valid = (i: number) => samePair(pair) && !present?.checked && !start.disabled && !end.disabled
    && !end.value && (i === 0 ? !start.value : calendarMonth(start.value) === months[0]);
  if (!present) return selectMonths(pair, months, valid);
  if (!await selectMonths([start], [months[0]], valid) || !valid(1)) return false;
  if (months[1] === '至今') {
    if (present.disabled || present !== mihoyoPresent(pair)) return false;
    present.click();
    await new Promise(resolve => setTimeout(resolve, 80));
    if (present.checked && present.isConnected && !end.value && start.isConnected && calendarMonth(start.value) === months[0]) return true;
  } else if (await selectMonths([end], [months[1]], () => valid(1))) {
    return samePair(pair) && !present.checked && calendarMonth(start.value) === months[0];
  }
  // 独立月历可能仅第一端成功。第二端失败时只清理本次写入且未被修改的起始月。
  if (valid(1)) await clear(start);
  return false;
}

export async function clearMihoyoPeriod(pair: HTMLInputElement[], owned: (input: HTMLInputElement) => boolean) {
  if (!samePair(pair) || !owned(pair[0])) return false;
  const [start, end] = pair;
  const present = mihoyoPresent(pair);
  if (present?.checked) {
    if (!owned(present) || end.value || present.disabled) return false;
    present.click();
    if (!await waitFor(() => !present.checked)) return false;
  } else {
    if (!owned(end)) return false;
    if (!present) return await clear(start) && !end.value;
    if (!await clear(end)) return false;
  }
  return samePair(pair) && !present?.checked && !end.value && owned(start) && await clear(start);
}
