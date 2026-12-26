import { getLogicalControlValue, type FormControl } from './controlSemantics';
import { mihoyoListSection } from './formSections';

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

// 米哈游每条记录的删除入口独立放在该行正前方，不能用整张卡片的第一个删除按钮。
function mihoyoRemoval(module: HTMLElement, row: HTMLElement, inputs: FormControl[]) {
  if (row.parentElement !== module || !row.matches('.ant-row')
    || rowInputs(row).length !== inputs.length || !inputs.every(input => row.contains(input))
    || row.querySelector('input[type=file], input[type=hidden], [contenteditable]')) return;
  const wrapper = row.previousElementSibling;
  if (!wrapper?.matches('.rfe-resume-form-pc-form-list-renderer-delete-icon-wrapper')
    || wrapper.querySelector(controls)) return;
  const buttons = wrapper.querySelectorAll('button');
  const button = buttons[0];
  if (buttons.length === 1 && button.matches('button[type=button].ant-btn-dangerous:enabled')
    && !button.closest('a, [aria-disabled=true], [aria-hidden=true], [role=dialog]')
    && button.getClientRects().length && clean(button.textContent || '') === '删除'
    && button.querySelector('[data-icon=delete]')) return button;
}

// 只跟踪新增前不存在的控件。整块重建、用户改过、无法唯一定位删除按钮时保留该行。
export function trackAddedRow(module: HTMLElement, before: FormControl[], canRemove = () => true) {
  const section = mihoyoListSection(module);
  if (typeof location === 'undefined' || (!section && !hosts.has(location.hostname))) return;
  const page = location.href;
  if (!before.every(input => module.contains(input))) return;
  const inputs = rowInputs(module).filter(input => !before.includes(input));
  if (inputs.length < 2 || inputs.some(input => input.type === 'file' && input.value)) return;
  // 记录撤销归属时按每个按钮的实际选中状态比较，不让同组未选项也被判作改动。
  const read = (input: FormControl) => section && input instanceof HTMLInputElement && input.type === 'radio'
    ? input.checked : getLogicalControlValue(input);
  const original = inputs.map(read);
  const row = section && Array.from(module.querySelectorAll<HTMLElement>(':scope > .ant-row'))
    .find(item => item.contains(inputs[0]));
  const removeAction = row && mihoyoRemoval(module, row, inputs);
  if (section && (original.some(Boolean) || !removeAction)) return;
  let modified = false;
  function onEdit(event: Event) {
    if (!event.isTrusted) return;
    // 脚本 click() 选择学习形式或“至今”也会产生可信的 input/change。
    // 用户操作由可信的 click、pointerdown 和 keydown 单独记录。
    if (event.target instanceof HTMLInputElement && (event.type === 'change' || event.type === 'input')
      && (event.target.type === 'checkbox' || (row && event.target.type === 'radio'))) return;
    modified = true;
  }
  // 用户也可能直接点日期或下拉框的外层图标。
  row?.addEventListener('pointerdown', onEdit, true);
  for (const input of inputs) {
    input.addEventListener('click', onEdit);
    input.addEventListener('keydown', onEdit);
    input.addEventListener('input', onEdit);
    input.addEventListener('change', onEdit);
  }
  const dispose = () => {
    row?.removeEventListener('pointerdown', onEdit, true);
    for (const input of inputs) {
      input.removeEventListener('click', onEdit);
      input.removeEventListener('keydown', onEdit);
      input.removeEventListener('input', onEdit);
      input.removeEventListener('change', onEdit);
    }
  };
  let pendingAction: HTMLElement | undefined;
  function removalBlocker(owned: (input: FormControl) => boolean) {
    if (modified) return '记录有手动操作';
    if (!canRemove() || page !== location.href || !module.isConnected
      || before.some(input => !module.contains(input)) || inputs.some(input => !module.contains(input))) {
      return '页面或控件已变更';
    }
    if (inputs.some((input, i) => read(input) !== original[i] && !owned(input))) return '记录中有其他内容';
    if (!row) return;
    if (!removeAction || mihoyoListSection(module) !== section) return '无法确认新增记录';
    if (mihoyoRemoval(module, row, inputs) === removeAction) return;
    if (row.previousElementSibling?.querySelectorAll('button')[0] === removeAction
      && (removeAction.disabled || !removeAction.getClientRects().length)) return '删除按钮暂不可用';
    return '无法确认原删除按钮';
  }
  return {
    inputs,
    dispose,
    section,
    removalBlocker,
    remove(owned: (input: FormControl) => boolean = () => false) {
      if (removalBlocker(owned)) return false;
      if (row) {
        if (!removeAction) return false;
        removeAction.click();
        return true;
      }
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
          || inputs.some((input, i) => !row.contains(input) || (read(input) !== original[i] && !owned(input)))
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
