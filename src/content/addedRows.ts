import { getLogicalControlValue, type FormControl } from './controlSemantics';

const controls = 'input:not([type=hidden]), textarea, select';
const removeLabel = /^删除这段经历$/;
const clean = (text: string) => text.replace(/[\s\uE000-\uF8FF]/g, '');

export function rowInputs(module: HTMLElement): FormControl[] {
  return Array.from(module.querySelectorAll<FormControl>(controls));
}

// 只跟踪新增前不存在的控件。整块重建、用户改过、无法唯一定位删除按钮时保留该行。
export function trackAddedRow(module: HTMLElement, before: FormControl[]) {
  // 仅此页面已验证“删除这段经历”直接撤掉未保存的新行。其他站点保留行并提示。
  if (typeof location === 'undefined' || location.hostname !== 'zhaopin.meituan.com') return;
  if (!before.every(input => module.contains(input))) return;
  const inputs = rowInputs(module).filter(input => !before.includes(input));
  if (inputs.length < 2 || inputs.some(input => input.type === 'file' && input.value)) return;
  const original = inputs.map(input => getLogicalControlValue(input));
  let modified = false;
  function onEdit(event: Event) {
    if (event.isTrusted) modified = true;
  }
  for (const input of inputs) {
    input.addEventListener('input', onEdit);
    input.addEventListener('change', onEdit);
  }
  const dispose = () => inputs.forEach(input => {
    input.removeEventListener('input', onEdit);
    input.removeEventListener('change', onEdit);
  });
  return {
    dispose,
    remove() {
      dispose();
      if (modified || !module.isConnected || before.some(input => !module.contains(input))
        || inputs.some((input, i) => !module.contains(input) || getLogicalControlValue(input) !== original[i])) return false;
      const candidates = Array.from(module.querySelectorAll<HTMLElement>('button, [role=button], [title], [aria-label], span, div'))
        .filter(node => node.getClientRects().length && !node.matches(':disabled, [aria-disabled=true]')
          && !node.closest('a[href], button[type=submit], button[type=reset]')
          && !node.querySelector(controls)
          && removeLabel.test(clean(node.getAttribute('aria-label') || node.title || node.textContent || '')));
      const old = rowInputs(module).filter(input => !inputs.includes(input));
      const local = candidates.filter(node => {
        for (let row = node.parentElement; row && module.contains(row); row = row.parentElement) {
          if (old.some(input => row!.contains(input))) break;
          if (inputs.every(input => row!.contains(input))) return true;
        }
        return false;
      });
      const specific = local.filter(node => !local.some(other => node !== other && node.contains(other)));
      if (specific.length !== 1) return false;
      const action = specific[0].closest('button') || specific[0];
      if (action instanceof HTMLButtonElement && action.form && action.type !== 'button') return false;
      action.click();
      return true;
    },
    gone: () => inputs.every(input => !input.isConnected),
  };
}
