import assert from 'node:assert/strict';
import test from 'node:test';
import { trackAddedRow } from './addedRows.ts';
import { findSectionModule, isMihoyoAddButton } from './formSections.ts';
import { getChoiceGroup, getChoiceQuestion, getLogicalControlValue, isLogicalChoiceRepresentative } from './controlSemantics.ts';
import {
  canFillMihoyoWechat, clearMihoyoWechatType, isMihoyoAuxiliary, mihoyoField,
  selectMihoyoDegree, selectMihoyoWechat,
} from './mihoyoResume.ts';
import { FieldType } from '../shared/types.ts';

const page = 'https://jobs.mihoyo.com/#/campus/resume/position/edit/123';
test.beforeEach(() => Object.assign(globalThis, { location: new URL(page), HTMLInputElement: class {} }));
test.afterEach(() => {
  for (const key of ['location', 'HTMLInputElement', 'document']) Reflect.deleteProperty(globalThis, key);
});

function list(education: boolean) {
  return {
    isConnected: true, matches: () => true,
    closest: (selector: string) => selector === (education ? '#resume-form-edu' : '#resume-form-intern'),
  };
}

test('无 name 单选按本题归组，已选调剂不报缺失，且不影响另一行的学习形式', () => {
  function question(title: string, labels: string[], selected: number) {
    const choices: HTMLInputElement[] = [];
    const group = {
      closest: () => ({ querySelector: () => ({ textContent: title }) }),
      querySelectorAll: () => choices,
    };
    labels.forEach((textContent, index) => choices.push(Object.assign(new HTMLInputElement(), {
      type: 'radio', name: '', id: '', checked: index === selected, getRootNode: () => ({}),
      closest: (query: string) => query === 'label' ? { textContent } : group,
    })));
    return choices;
  }
  const swap = question('是否接受岗位调剂', ['是', '否'], 0);
  const education = question('学习形式', ['全日制', '非全日制'], -1);
  assert.deepEqual(getChoiceGroup(swap[1]), swap);
  assert.equal(getLogicalControlValue(swap[1]), '是');
  assert.equal(isLogicalChoiceRepresentative(swap[1]), false);
  assert.equal(getLogicalControlValue(education[0]), '');
  assert.equal(getChoiceQuestion(education[0]), '学习形式');
});

test('只从本行学历下拉选择精确选项，已有选择不覆盖，学校所在地不识别成学校', async () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'MouseEvent');
  let selected = '', open = false, attempts = 0;
  const select = {
    querySelector: (key: string) => key === '.ant-select-selector'
      ? { scrollIntoView() {}, dispatchEvent: () => { open = ++attempts === 2; } } : { textContent: selected },
  };
  const degree = {
    ownerDocument: Object.assign(new EventTarget(), {
      getElementById: (id: string) => id === 'local-list' && { closest: () => popup },
    }),
    id: 'educations_1_degree', isConnected: true, value: '', focus: () => undefined, blur: () => { open = false; },
    closest: (key: string) => key === '.ant-select' || key === '#resume-form-edu .ant-select' ? select : null,
    getAttribute: (name: string) => name === 'aria-expanded' ? String(open) : 'local-list',
  } as unknown as HTMLInputElement;
  const popup = { querySelectorAll: () => ['本科及以上', '本科', '专科'].map(textContent => ({
    textContent, getClientRects: () => [1], closest: () => null, click: () => { selected = textContent; },
  })) };
  Object.assign(globalThis, { MouseEvent: class {} });
  try {
    assert.equal(await selectMihoyoDegree(degree, '本科'), true);
    assert.equal(await selectMihoyoDegree(degree, '专科'), false);
    assert.equal(attempts, 2);
    assert.equal(selected, '本科');
    const address = { id: 'educations_1_schoolAddress', closest: (s: string) => s === '#resume-form-edu' ? {} : null };
    assert.equal(mihoyoField(address as unknown as HTMLInputElement), FieldType.UNKNOWN);
  } finally {
    if (prior) Object.defineProperty(globalThis, 'MouseEvent', prior);
    else Reflect.deleteProperty(globalThis, 'MouseEvent');
  }
});

test('IM 只填本组微信，已有 QQ、手填账号和多行联系方式均不动', async () => {
  let selected = 'QQ', inputs = 2;
  const item = {
    querySelectorAll: () => Array(inputs),
    querySelector: () => ({ textContent: 'IM（微信/QQ）' }),
  };
  const select = { querySelectorAll: () => selected ? [{ textContent: selected }] : [] };
  const group = {
    closest: () => item,
    querySelector: (s: string): HTMLInputElement => s.includes('imList') ? account : kind,
  };
  const account = Object.assign(new HTMLInputElement(), {
    id: 'resumeInfo_imList', type: 'text', value: '', isConnected: true, closest: () => group,
  });
  const kind = Object.assign(new HTMLInputElement(), {
    id: 'rc_select_3', type: 'search', value: '', isConnected: true,
    closest: (s: string) => s === '.ant-space-compact' ? group : s.includes('.ant-select') ? select : null,
    getAttribute: (s: string) => s === 'role' ? 'combobox' : null,
  });
  assert.equal(mihoyoField(account), FieldType.WECHAT);
  assert.equal(isMihoyoAuxiliary(kind), true);
  assert.equal(await selectMihoyoWechat(account, kind), false);
  assert.equal(await clearMihoyoWechatType(kind), false);
  selected = '微信';
  assert.equal(await selectMihoyoWechat(account, kind), true);
  account.value = '手填账号';
  assert.equal(canFillMihoyoWechat(account), false);
  assert.equal(await clearMihoyoWechatType(kind), false);
  account.value = '';
  selected = '';
  assert.equal(canFillMihoyoWechat(account), true);
  inputs++;
  assert.equal(canFillMihoyoWechat(account), false);
});

test('米哈游加号按钮只匹配自己的模块，空实习列表也能定位，拒绝同名标题及重复按钮', () => {
  const education = list(true), internship = list(false);
  const button = {
    parentElement: education, textContent: '教育背景', matches: () => true, closest: () => null,
    getClientRects: () => [1], querySelector: (selector: string) => selector === '[data-icon=plus]',
  };
  const add = { ...button, parentElement: internship, textContent: '实习经历' };
  const buttons = [button, add];
  Object.assign(globalThis, { document: { querySelectorAll: () => buttons } });
  assert.equal(findSectionModule('education'), education);
  assert.equal(findSectionModule('experience', true), internship);
  assert.equal(findSectionModule('experience', false), undefined);
  assert.equal(isMihoyoAddButton({ ...button, textContent: '实习经历' } as unknown as HTMLElement, 'education'), false);
  buttons.push({ ...add });
  assert.equal(findSectionModule('experience', true), undefined);
  button.querySelector = () => false;
  assert.equal(findSectionModule('education'), undefined);
});

function setup() {
  const field = () => Object.assign(new EventTarget(), { value: '' }) as unknown as HTMLInputElement;
  const old = field(), inserted = [field(), field()];
  const clicks: string[] = [];
  const action = {
    textContent: '删 除', matches: () => true, closest: () => null, getClientRects: () => [1],
    querySelector: (selector: string) => selector === '[data-icon=delete]', click: () => clicks.push('新增行'),
  };
  const buttons = [action];
  const row = Object.assign(new EventTarget(), {
    parentElement: list(false), matches: () => true, querySelectorAll: () => inserted,
    querySelector: () => null, contains: (i: HTMLInputElement) => inserted.includes(i),
    previousElementSibling: { matches: () => true, querySelector: () => null, querySelectorAll: () => buttons },
  });
  const module = Object.assign(row.parentElement, {
    contains: (i: HTMLInputElement) => i === old || inserted.includes(i),
    querySelectorAll: (selector: string) => selector.includes('ant-row') ? [row] : [old, ...inserted],
  }) as unknown as HTMLElement;
  return { track: () => trackAddedRow(module, [old]), old, inserted, buttons, clicks };
}

test('删除仅限新增空行。用户改过的字段、后加的字段及已有值都受到保护', () => {
  const { track, old, inserted, clicks } = setup();
  old.value = '原单位';
  const record = track();
  assert.ok(record);
  inserted[0].value = '新增单位';
  assert.equal(track(), undefined);
  assert.equal(record.remove(), false);
  const owned = (input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) => input === inserted[0];
  inserted[1].value = '手动改写';
  assert.equal(record.remove(owned), false);
  inserted[1].value = '';
  inserted.push({ value: '后来出现的字段' } as HTMLInputElement);
  assert.equal(record.remove(owned), false);
  inserted.pop();
  assert.equal(record.remove(owned), true);
  assert.deepEqual(clicks, ['新增行']);
  assert.equal(old.value, '原单位');
  record.dispose();
});

test('新增后删除按钮被替换、出现多个删除入口或已切换页面时停止', () => {
  const { track, buttons, clicks } = setup();
  const record = track();
  assert.ok(record);
  const [original] = buttons;
  buttons.push({ ...original });
  assert.equal(record.remove(), false);
  buttons.shift();
  assert.equal(record.remove(), false);
  buttons[0] = original;
  location.hash = '#/campus/resume/position/edit/456';
  assert.equal(record.remove(), false);
  assert.deepEqual(clicks, []);
  record.dispose();
});
