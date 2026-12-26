import { FieldType, type ResumeVariant, type UserProfile } from '../shared/types';
import { FieldMatcher } from '../utils/fieldMatcher';
import { getChoiceLabel, getLogicalControlValue, normalizeComparable, type FormControl } from './controlSemantics';
import { isMihoyoResume, mihoyoPair, mihoyoPresent } from './mihoyoDates';

const personal = new Map([
  ['resumeInfo_imList', FieldType.WECHAT],
  ['resumeInfo_lastName', FieldType.LAST_NAME_PINYIN], ['resumeInfo_firstName', FieldType.FIRST_NAME_PINYIN],
  ['resumeInfo_nicknameList', FieldType.NICKNAME], ['resumeInfo_birthPlace', FieldType.HOMETOWN],
  ['resumeInfo_selfWebList', FieldType.HOMEPAGE], ['resumeInfo_workUrlList', FieldType.PORTFOLIO_URL],
  ['resumeInfo_personalDesc', FieldType.SELF_EVALUATION],
]);
const education = new Map([
  ['schoolName', FieldType.SCHOOL], ['college', FieldType.COLLEGE],
  ['major', FieldType.MAJOR], ['degree', FieldType.DEGREE],
  ['schoolAddress', FieldType.SCHOOL_ADDRESS],
]);
const internship = new Map([
  ['companyName', FieldType.COMPANY], ['jobTitle', FieldType.POSITION], ['summary', FieldType.DESCRIPTION],
  ['industry', FieldType.INDUSTRY], ['companyAddress', FieldType.WORK_LOCATION],
]);

// 只用所选简历的短字段组织自述，不从工作长文中猜测成果，也不回写个人资料。
export function mihoyoSelfDescription(profile: UserProfile): string | undefined {
  // 方向和到岗时间已按本次选择过滤。未选简历时，resume 仍可能指向默认文件。
  const { personal } = profile;
  // 只取快照中的经历，避开为兼容旧简历而补入的设置页经历。
  const selected = (profile.resume as ResumeVariant | undefined)?.parsedProfile;
  const experience = selected?.experience ?? profile.experience;
  const short = (text?: string) => {
    const value = text?.trim().replace(/[。；]+$/, '') || '';
    return value.length <= 80 && !/[\r\n<>@]|https?:|\d{7,}/i.test(value) ? value : '';
  };
  const direction = short(personal.jobDirection).replace(/\s+[/／]\s*/g, '、');
  const availability = short(personal.availability);
  if (!direction && !availability) return;
  const jobs = experience.flatMap(job => {
    const company = short(job.company);
    const position = short(job.position);
    const role = /^(.{1,32}实习生)(?:[（(]([^（）()]{1,24})方向[）)])?$/.exec(position);
    if (!role || !company || company.length > 40) return [];
    return [{ company, position, title: role[1], focus: role[2] }];
  }).slice(0, 2);
  if (!jobs.length) return;
  const [a, b] = jobs;
  const spaced = (text: string) => /^[A-Za-z]/.test(text) ? ' ' + text : text;
  let intro = '我' + jobs.map(job => '在' + job.company + '担任' + spaced(job.position)).join('，') + '。';
  if (b && a.company !== b.company && a.title === b.title && a.focus && b.focus && a.focus !== b.focus) {
    intro = '我在' + a.company + '和' + b.company + '担任' + spaced(a.title)
      + '，分别参与' + a.focus + '和' + b.focus + '相关工作。';
  }
  return intro + (direction ? '求职方向为' + spaced(direction) + '。' : '') + (availability ? availability + '。' : '');
}

// 一行内的学校所在地、所在行业和工作地点不能按相邻的学校或公司名匹配。
export function mihoyoField(element: FormControl, identifiers?: ReturnType<typeof FieldMatcher.extractIdentifiers>) {
  if (!isMihoyoResume()) return;
  if (identifiers) {
    const { name, id, placeholder, labelText, autocomplete, contextText } = identifiers;
    if (FieldMatcher.isVerificationCode(name, id, placeholder, labelText, autocomplete)
      || FieldMatcher.isThirdPartyContact(name, id, placeholder, labelText, contextText)) return FieldType.UNKNOWN;
  }
  const known = personal.get(element.id);
  if (known) return known;
  const edu = element.closest('#resume-form-edu');
  if (!edu && !element.closest('#resume-form-intern')) return;
  const pair = mihoyoPair(element);
  if (pair && element.type !== 'radio') {
    const start = element === pair[0];
    if (edu) return start ? FieldType.EDUCATION_START_DATE : FieldType.GRADUATION_DATE;
    return start ? FieldType.START_DATE : FieldType.END_DATE;
  }
  if (edu && element.type === 'radio' && element.closest('.ant-radio-group')) {
    const title = element.closest('.ant-form-item')?.querySelector('.ant-form-item-label');
    if (title?.textContent?.trim() === '学习形式') return FieldType.EDUCATION_TYPE;
  }
  const key = (edu ? /^educations_\d+_(\w+)$/ : /^practices_\d+_(\w+)$/).exec(element.id)?.[1];
  if (key) return (edu ? education : internship).get(key) ?? FieldType.UNKNOWN;
}

export function isMihoyoAuxiliary(element: FormControl) {
  if (!isMihoyoResume()) return false;
  // IM 的搜索框只选择类型，账号必须写进相邻的文本框。
  if (element.type === 'search' && element.closest('.ant-space-compact')?.querySelector('#resumeInfo_imList')) return true;
  // 附件上传、隐私确认及“至今”均非独立的快填字段。
  if (element.type === 'checkbox' && element.closest('label')?.textContent?.includes('隐私政策')) return true;
  const pair = mihoyoPair(element);
  if (!pair) return false;
  const box = mihoyoPresent(pair);
  return element === box || (element === pair[1] && !!box?.checked);
}

export function selectMihoyoStudyForm(choices: HTMLInputElement[], value: string) {
  const form = (text: string) => normalizeComparable(text).replace(/^统招(?=(?:非)?全日制$)/, '');
  const exact = choices.filter(choice => form(getChoiceLabel(choice)) === form(value));
  if (exact.length !== 1 || exact[0].disabled || choices.some(choice => choice.checked)) return false;
  exact[0].click();
  return exact[0].checked;
}

export function isMihoyoDegree(input: HTMLInputElement) {
  return isMihoyoResume() && /^educations_\d+_degree$/.test(input.id)
    && !!input.closest('#resume-form-edu .ant-select');
}

// 只接受官网原有的一对类型和账号。已有 QQ、额外账号或未知结构都留给本人。
export function mihoyoIM(element: FormControl) {
  if (!isMihoyoResume() || (element.id !== 'resumeInfo_imList' && element.type !== 'search')) return;
  const group = element.closest('.ant-space-compact');
  const item = group?.closest('.ant-form-item');
  if (!group || !item || item.querySelectorAll('input').length !== 2
    || item.querySelector('.ant-form-item-label label')?.textContent?.trim() !== 'IM（微信/QQ）') return;
  const account = group.querySelector<HTMLInputElement>('input#resumeInfo_imList');
  const kind = group.querySelector<HTMLInputElement>('.ant-select-allow-clear input[role=combobox]');
  if (!account || !kind || (element !== kind && element !== account)) return;
  return { account, kind };
}

export function canFillMihoyoWechat(element: FormControl) {
  const pair = mihoyoIM(element);
  if (!pair || pair.account !== element || pair.account.disabled || pair.account.readOnly
    || pair.account.value || pair.kind.disabled || pair.kind.value) return false;
  const kind = getLogicalControlValue(pair.kind);
  return !kind || kind === '微信';
}

export async function selectMihoyoWechat(account: HTMLInputElement, kind: HTMLInputElement) {
  if (!canFillMihoyoWechat(account) || mihoyoIM(account)?.kind !== kind) return false;
  if (getLogicalControlValue(kind) !== '微信' && !await selectMihoyoOption(kind, '微信',
    () => mihoyoIM(account)?.kind === kind && canFillMihoyoWechat(account))) return false;
  return account.isConnected && canFillMihoyoWechat(account) && mihoyoIM(account)?.kind === kind
    && getLogicalControlValue(kind) === '微信';
}

export async function clearMihoyoWechatType(kind: HTMLInputElement) {
  const im = mihoyoIM(kind);
  if (!im || im.account.value || im.kind !== kind || getLogicalControlValue(kind) !== '微信') return false;
  const clear = kind.closest('.ant-select')?.querySelector<HTMLElement>('.ant-select-clear');
  if (!clear || clear.closest('a,button,[aria-disabled=true]')) return false;
  clear.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  for (let i = 0; i < 10 && getLogicalControlValue(kind); i++) await new Promise(resolve => setTimeout(resolve, 40));
  return !getLogicalControlValue(kind);
}

export function selectMihoyoDegree(input: HTMLInputElement, value: string) {
  return selectMihoyoOption(input, value.replace(/^(硕士|博士)研究生$/, '$1'), () => isMihoyoDegree(input));
}

// Ant Select 使用 mousedown 打开，虚拟列表里的隐藏 role=option 不能接收真实选择。
async function selectMihoyoOption(input: HTMLInputElement, expected: string, valid: () => boolean) {
  const select = input.closest('.ant-select');
  const trigger = select?.querySelector<HTMLElement>('.ant-select-selector');
  const read = () => select?.querySelector('.ant-select-selection-item')?.textContent?.trim();
  if (!trigger || read() || input.value || input.disabled || !valid()) return false;
  const doc = input.ownerDocument;
  let interrupted = false;
  const stop = (event: Event) => { if (event.isTrusted) interrupted = true; };
  const canSelect = () => !interrupted && input.isConnected && !input.disabled && valid()
    && input.closest('.ant-select') === select && !read() && !input.value;
  doc.addEventListener('pointerdown', stop, true);
  doc.addEventListener('keydown', stop, true);
  try {
    trigger.scrollIntoView({ block: 'center', inline: 'nearest' });
    for (let i = 0; i < 20; i++) {
      if (!canSelect()) return false;
      // 上一个输入框的异步失焦可能立刻关闭列表。只在仍为空、无人接手时重开一次。
      if ((i === 0 || i === 4) && input.getAttribute('aria-expanded') !== 'true') {
        input.focus({ preventScroll: true });
        trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      }
      await new Promise(resolve => setTimeout(resolve, 40));
      if (!canSelect()) return false;
      const id = input.getAttribute('aria-controls') || input.getAttribute('aria-owns');
      const popup = id && doc.getElementById(id)?.closest('.ant-select-dropdown:not(.ant-select-dropdown-hidden)');
      if (!popup || input.getAttribute('aria-expanded') !== 'true') continue;
      const options = Array.from(popup.querySelectorAll<HTMLElement>('.ant-select-item-option'))
        .filter(option => option.getClientRects().length && option.textContent?.trim() === expected
          && !option.closest('a,button,[aria-disabled=true],.ant-select-item-option-disabled'));
      if (options.length !== 1) continue;
      options[0].click();
      for (let step = 0; step < 12 && !read(); step++) await new Promise(resolve => setTimeout(resolve, 40));
      return read() === expected;
    }
    return false;
  } finally {
    doc.removeEventListener('pointerdown', stop, true);
    doc.removeEventListener('keydown', stop, true);
    if (!interrupted && input.getAttribute('aria-expanded') === 'true') input.blur();
  }
}
