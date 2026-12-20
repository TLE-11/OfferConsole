import { getLogicalControlValue, type FormControl } from './controlSemantics';

const controls = 'input:not([type=hidden]), textarea, select';
const hosts = new Set(['zhaopin.meituan.com', 'jobs.bytedance.com', 'campus-talent.alibaba.com', 'join.qq.com']);

function isRemoveAction(node: HTMLElement) {
  const label = clean(node.getAttribute('aria-label') || node.title || node.textContent || '');
  if (label === '删除这段经历') return true;
  if (location.hostname === 'jobs.bytedance.com') {
    return !label && node.matches('button.ud__button--icon') && !!node.querySelector('svg[data-icon="DeleteTrashOutlined"]');
  }
  return location.hostname === 'join.qq.com' && /^(删除|删除经历|删除该经历|删除实习经历|删除项目经历)$/.test(label);
}
const clean = (text: string) => text.replace(/[\s\uE000-\uF8FF]/g, '');

// 只接受阿里新增行自己触发的二次确认。遇到已有弹层、多义按钮或其他提示时交给用户处理。
function removalTooltips() {
  return Array.from(document.querySelectorAll<HTMLElement>('[role=tooltip]'))
    .filter(node => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden');
}

export function removalConfirmation(dialog: HTMLElement) {
  if (clean(dialog.textContent || '') !== '确认要删除本项吗？确定取消') return;
  const buttons = Array.from(dialog.querySelectorAll('button')).filter(button =>
    button.getClientRects().length && !button.disabled && button.type === 'button'
    && !button.closest('a,form,[aria-disabled=true]'));
  if (buttons.length === 2 && clean(buttons[0].textContent || '') === '确定'
    && clean(buttons[1].textContent || '') === '取消') return buttons[0];
}

export function rowInputs(module: HTMLElement): FormControl[] {
  return Array.from(module.querySelectorAll<FormControl>(controls));
}

// 只跟踪新增前不存在的控件。整块重建、用户改过、无法唯一定位删除按钮时保留该行。
export function trackAddedRow(module: HTMLElement, before: FormControl[], canRemove = () => true) {
  if (typeof location === 'undefined' || !hosts.has(location.hostname)) return;
  const page = location.href;
  if (!before.every(input => module.contains(input))) return;
  const inputs = rowInputs(module).filter(input => !before.includes(input));
  if (inputs.length < 2 || inputs.some(input => input.type === 'file' && input.value)) return;
  const original = inputs.map(input => getLogicalControlValue(input));
  let modified = false;
  function onEdit(event: Event) {
    if (!event.isTrusted) return;
    // checkbox.click() 也会触发浏览器生成的 input 和 change，用实际点击区分。
    if (event.target instanceof HTMLInputElement && event.target.type === 'checkbox'
      && (event.type === 'change' || event.type === 'input')) return;
    modified = true;
  }
  for (const input of inputs) {
    input.addEventListener('click', onEdit);
    input.addEventListener('keydown', onEdit);
    input.addEventListener('input', onEdit);
    input.addEventListener('change', onEdit);
  }
  const dispose = () => inputs.forEach(input => {
    input.removeEventListener('click', onEdit);
    input.removeEventListener('keydown', onEdit);
    input.removeEventListener('input', onEdit);
    input.removeEventListener('change', onEdit);
  });
  let pendingAction: HTMLElement | undefined;
  return {
    inputs,
    dispose,
    remove(owned: (input: FormControl) => boolean = () => false) {
      if (!canRemove() || modified || page !== location.href || !module.isConnected || before.some(input => !module.contains(input))
        || inputs.some((input, i) => !module.contains(input) || (getLogicalControlValue(input) !== original[i] && !owned(input)))) return false;
      const candidates = Array.from(module.querySelectorAll<HTMLElement>('button, [role=button], [title], [aria-label], span, div'))
        .filter(node => node.getClientRects().length && !node.matches(':disabled, [aria-disabled=true]')
          && !node.closest('a[href], button[type=submit], button[type=reset]')
          && !node.querySelector(controls)
          && isRemoveAction(node));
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
      if (action !== specific[0] && !isRemoveAction(action)) return false;
      if (location.hostname === 'campus-talent.alibaba.com') {
        if (removalTooltips().length || !action.closest('.table-field-tiled-item')) return false;
        pendingAction = action;
      }
      action.click();
      return true;
    },
    async confirmRemoval(owned: (input: FormControl) => boolean) {
      const action = pendingAction;
      pendingAction = undefined;
      if (!action) return;
      for (let step = 0; step < 10; step++) {
        await new Promise(resolve => setTimeout(resolve, 40));
        const dialogs = removalTooltips();
        if (!dialogs.length) continue;
        const row = action.closest('.table-field-tiled-item');
        if (!canRemove() || modified || dialogs.length !== 1 || !row || page !== location.href || !module.contains(row)
          || before.some(input => !module.contains(input) || row.contains(input))
          || inputs.some((input, i) => !row.contains(input) || (getLogicalControlValue(input) !== original[i] && !owned(input)))
          || rowInputs(row as HTMLElement).some(input => !inputs.includes(input))) return;
        const ok = removalConfirmation(dialogs[0]);
        if (!ok || document.activeElement !== ok) continue;
        ok.click();
        return;
      }
    },
    gone: () => inputs.every(input => !input.isConnected),
  };
}
