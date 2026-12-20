import { rowInputs, trackAddedRow } from './addedRows';
import { getLogicalControlValue, type FormControl } from './controlSemantics';

const rowSelector = '.table-field-tiled-item';
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// 仅接受当前官网已核对的整行空白模板。控件数、顺序或种类变化时保留原行。
export function blankEducation(row: HTMLElement, degree?: FormControl) {
  const fields = rowInputs(row);
  if (fields.length !== 12 || (degree && degree !== fields[0])
    || !fields[0].closest('.next-select-single.next-no-search')
    || fields[1].getAttribute('placeholder') !== '起始日期' || fields[2].getAttribute('placeholder') !== '结束日期'
    || !fields[3].getAttribute('placeholder')?.includes('学校全称')
    || row.querySelector('input[type=hidden], [contenteditable], a[href], [role=checkbox]')) return false;
  return fields.every(field => field instanceof HTMLInputElement && field.type === 'text'
    && field.getClientRects().length && !field.disabled && !field.value
    && (field === degree || !getLogicalControlValue(field)));
}

function addButton(module: HTMLElement) {
  const buttons = Array.from(module.querySelectorAll('button')).filter(button =>
    button.textContent?.replace(/[\s\uE000-\uF8FF]/g, '') === '添加教育情况'
    && button.type === 'button' && !button.disabled && button.getClientRects().length
    && !button.closest('a, [aria-disabled=true]'));
  return buttons.length === 1 ? buttons[0] : undefined;
}

export function captureAliEducation() {
  if (typeof location === 'undefined' || location.origin !== 'https://campus-talent.alibaba.com'
    || location.pathname !== '/personal/resume' || window !== window.top) return;
  const page = location.href;
  const modules = Array.from(document.querySelectorAll<HTMLElement>('.deep-table-form-field[class*="EducationInfo--educations--"]'))
    .filter(item => !item.querySelector('.deep-table-form-field[class*="EducationInfo--educations--"]') && addButton(item));
  if (modules.length !== 1) return;
  const [module] = modules;
  const rows = () => Array.from(module.querySelectorAll<HTMLElement>(rowSelector));
  const [row] = rows();
  if (!row || rows().length !== 1 || !blankEducation(row)) return;
  const inputs = rowInputs(row);
  const degree = inputs[0];
  const listeners = new AbortController();
  const dispose = () => listeners.abort();
  // 用户选择下拉项、点击保存、手填后又清空都不能再替换原行。
  for (const type of ['pointerdown', 'keydown', 'input', 'change']) {
    document.addEventListener(type, event => {
      if (!event.isTrusted) return;
      if ((type === 'input' || type === 'change') && event.target instanceof HTMLInputElement
        && event.target.type === 'checkbox') return;
      if (event.composedPath().some(node => node instanceof Element
        && node.matches('[data-job-applymate-ui], [data-job-applymate-overlay]'))) return;
      dispose();
    }, { capture: true, signal: listeners.signal });
  }
  const same = () => !listeners.signal.aborted && page === location.href && module.isConnected
    && module.contains(row) && rowInputs(row).every((field, i) => field === inputs[i]);
  return {
    degree, dispose,
    async restore(owned: (field: FormControl) => boolean) {
      const residual = () => same() && owned(degree) && !!getLogicalControlValue(degree) && blankEducation(row, degree);
      const add = addButton(module);
      if (!add || rows().length !== 1 || !residual()) return 'unchanged';
      add.click();
      for (let i = 0; i < 20 && rows().length === 1; i++) await wait(50);
      const fresh = rows().find(item => item !== row);
      if (!fresh) return 'unchanged';
      const safe = () => rows().length === 2 && module.contains(fresh)
        && blankEducation(fresh) && residual();
      if (!safe()) return 'extra';
      // 将新空行作为必须保留的控件。复用新增行的唯一按钮、精确提示及焦点检查。
      const target = trackAddedRow(module, rowInputs(fresh), safe);
      if (!target) return 'extra';
      try {
        if (!target.remove()) return 'extra';
        await target.confirmRemoval(() => false);
        for (let i = 0; i < 20 && rows().length === 2; i++) await wait(50);
        await wait(100);
        if (rows().length > 1) return 'extra';
        return rows().length === 1 && blankEducation(rows()[0]) ? 'restored' : 'unchanged';
      } finally {
        target.dispose();
      }
    },
  };
}
