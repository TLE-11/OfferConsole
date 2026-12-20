// 双月历先生成候选区间，只有点击该弹层内的确定才算完成。
// 日期不完整时不推算毕业时间、离职时间或“至今”。
export function monthPair(element: Element): HTMLInputElement[] | undefined {
  if (typeof location === 'undefined' || location.hostname !== 'campus-talent.alibaba.com'
    || !element.matches('input[placeholder="起始日期"],input[placeholder="结束日期"]')) return;
  let parent = element.parentElement;
  for (let depth = 0; parent && depth < 6; depth++, parent = parent.parentElement) {
    const inputs = Array.from(parent.querySelectorAll<HTMLInputElement>('input[placeholder="起始日期"],input[placeholder="结束日期"]'));
    if (inputs.length > 2) return;
    if (inputs.length === 2 && inputs[0].placeholder === '起始日期' && inputs[1].placeholder === '结束日期') return inputs;
  }
}

const visible = (el: HTMLElement) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(read: () => T): Promise<T> {
  for (let i = 0; i < 18; i++) {
    const value = read();
    if (value) return value;
    await delay(45);
  }
  return read();
}

function calendar() {
  const editors = Array.from(document.querySelectorAll<HTMLInputElement>('input[placeholder="YYYY-MM"]')).filter(visible);
  if (editors.length !== 2) return;
  let root = editors[0].parentElement;
  while (root && root !== document.body && !root.matches('form, main, [role=main]')) {
    if (root.contains(editors[1]) && root.querySelectorAll('table').length === 2) {
      const button = Array.from(root.querySelectorAll('button')).find(b =>
        b.textContent?.trim() === '确定' && (!b.form || b.type === 'button') && visible(b));
      if (button) return { root, editors, button };
    }
    root = root.parentElement;
  }
}

function monthValue(input: HTMLInputElement): string {
  return input.value.trim().replace(/[年/.]/g, '-').replace(/月$/, '');
}

export function ongoingMonthVisible(pair: HTMLInputElement[], box: HTMLInputElement, start: string) {
  return pair.length === 2 && box.isConnected && box.checked && !box.disabled && !calendar()
    && pair.every(input => input.isConnected && input.getAttribute('aria-invalid') !== 'true')
    && monthValue(pair[0]) === start && !pair[1].value;
}

export async function setMonthRange(pair: HTMLInputElement[], values: string[], ongoing?: HTMLInputElement): Promise<boolean> {
  // 只有本行明确勾选了“至今”才允许只选择左侧月份。不能用今天代替结束日期。
  const months = ongoing ? values.slice(0, 1) : values;
  const stillCurrent = () => !ongoing || (ongoing.checked && ongoing.isConnected && !ongoing.disabled);
  if (pair.length !== 2 || values.length !== 2 || !stillCurrent() || pair.some(input => input.disabled || input.value)
    || months.some(v => !/^(19|20)\d{2}-(0[1-9]|1[0-2])$/.test(v)) || (ongoing ? values[1] !== '至今' : values[0] > values[1])) return false;
  const matches = (input: HTMLInputElement, i: number) =>
    input.isConnected && monthValue(input) === (months[i] || '');
  // 上一次确认后弹层有退出动画，不能把它当作下一行的日历。
  if (!await until(() => !calendar())) return false;
  const opener = pair[0];
  opener.click();
  const panel = await until(calendar);
  const committed = () => stillCurrent() && pair.every(matches);
  try {
    if (!panel) return false;
    for (const [index, value] of months.entries()) {
      const [year, month] = value.split('-').map(Number);
      const buttons = () => Array.from(panel.root.querySelectorAll('button'))
        .filter(b => /^\d{4}$/.test(b.textContent?.trim() || '') && visible(b));
      const current = buttons()[index];
      if (!current || current.form && current.type !== 'button') return false;
      const cell = (label: string) => {
        const table = panel.root.querySelectorAll('table')[index];
        return Array.from(table?.querySelectorAll('td') || []).find(td =>
          td.textContent?.trim() === label && visible(td) && !td.matches('[aria-disabled=true], [class*=disabled]'));
      };
      if (Number(current.textContent) !== year) {
        current.click();
        const target = await until(() => cell(String(year)));
        if (!target) return false;
        (target.firstElementChild as HTMLElement || target).click();
        if (!await until(() => Number(buttons()[index]?.textContent) === year)) return false;
      }
      const choice = await until(() => cell(month + '月'));
      if (!choice) return false;
      (choice.firstElementChild as HTMLElement || choice).click();
      if (!await until(() => monthValue(panel.editors[index]) === value || committed())) return false;
    }
    // “至今”由单独复选框表示，网站禁用双月历的确定按钮。关闭后再核对主表单。
    if (ongoing && panel.button.disabled && committed() && panel.editors.every(matches)) {
      panel.editors[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      opener.blur();
      ongoing.focus({ preventScroll: true });
      await delay(100);
      return ongoingMonthVisible(pair, ongoing, months[0]);
    }
    // 输入框在确认前就会回显。仍需完成当前弹层的确认，否则会挡住下一行。
    const ready = await until(() => !visible(panel.button) || (!panel.button.disabled
      && panel.button.getAttribute('aria-disabled') !== 'true'
      && stillCurrent() && panel.editors.every(matches)));
    if (!ready || !stillCurrent()) return false;
    if (panel.button.isConnected && visible(panel.button)) panel.button.click();
    return await until(() => !calendar() && committed());
  } finally {
    if (panel && calendar()?.root === panel.root) {
      panel.editors[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      opener.blur();
    }
  }
}

export async function clearPicker(input: HTMLInputElement): Promise<boolean> {
  const picker = input.closest<HTMLElement>('.next-select, .next-combobox, .next-range-picker, .next-range-picker2, .next-date-picker')
    || input.closest<HTMLElement>('[class*="range-picker"]');
  if (!picker) return false;
  picker.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  await delay(50);
  const clear = picker.querySelector<HTMLElement>(
    '.next-icon-delete-filling, .next-icon-close, .next-icon-delete, .next-select-clear, [class*="clear-icon"], [aria-label="清除"]');
  if (!clear || clear.closest('a, button:not([type="button"])') || clear.textContent?.trim().match(/[\p{L}\p{N}]/u)) return false;
  clear.click();
  await delay(80);
  return true;
}
