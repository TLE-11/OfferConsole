import assert from 'node:assert/strict';
import test from 'node:test';
import { clearMihoyoPeriod, fillMihoyoPeriod, isMihoyoResume, mihoyoPair, mihoyoPresent } from './mihoyoDates.ts';

const page = 'https://jobs.mihoyo.com/#/campus/resume/position/edit/123';
test.beforeEach(() => Object.assign(globalThis, { location: new URL(page) }));
test.afterEach(() => Reflect.deleteProperty(globalThis, 'location'));

function row(education = false) {
  const kind = education ? '#resume-form-edu' : '#resume-form-intern';
  const root = {
    id: 'practices_0_startDate|endDate|now',
    querySelectorAll: (selector: string) => selector === 'input[type=radio]' ? [box] : pair,
  };
  const label = { textContent: '至今' };
  const closest = (selector: string) => selector.startsWith(kind) ? root : selector === 'label' ? label : null;
  const box = { closest, isConnected: true, checked: false, click: () => assert.fail('不可误点单选项') } as unknown as HTMLInputElement;
  const pair = (education ? ['就读时间', '毕业时间'] : ['请填写开始时间', '请填写结束时间'])
    .map((placeholder, i) => ({
      closest, isConnected: true, placeholder, id: i ? '' : 'educations_1_startDate|endDate', value: '',
      click: () => assert.fail('不可打开月历'),
    }) as unknown as HTMLInputElement);
  return { root, pair, box, label };
}

test('仅限米哈游校招编辑页，同一教育区间的两个输入框必须与官网结构一致', () => {
  const { pair } = row(true);
  assert.deepEqual(mihoyoPair(pair[0]), pair);
  assert.deepEqual(mihoyoPair(pair[1]), pair);
  assert.equal(mihoyoPresent(pair), undefined);
  for (const url of [page.replace('edit', 'preview'), page.replace('jobs.', 'other.'), page.replace('campus', 'social')]) {
    Object.assign(globalThis, { location: new URL(url) });
    assert.equal(isMihoyoResume(), false);
    assert.equal(mihoyoPair(pair[0]), undefined);
  }
  Object.assign(globalThis, { location: new URL(page) });
  pair[0].id = 'schools_0_startDate|endDate';
  assert.equal(mihoyoPair(pair[0]), undefined);
});

test('实习日期不可串行，已有值、声明单选或不完整日期不触发填写', async () => {
  const { pair, box, label } = row();
  const other = row();
  assert.deepEqual(mihoyoPair(box), pair);
  assert.equal(mihoyoPresent(pair), box);
  assert.equal(mihoyoPresent([pair[0], other.pair[1]]), undefined);
  assert.equal(await fillMihoyoPeriod(pair, ['2026-01', '至今'], other.box), false);
  assert.equal(await fillMihoyoPeriod(pair, ['2026-01', '']), false);
  assert.equal(await fillMihoyoPeriod(pair, ['2026-04', '2026-01']), false);
  pair[1].value = '2026-3';
  assert.equal(await fillMihoyoPeriod(pair, ['2026-01', '至今'], box), false);
  pair[1].value = '';
  box.checked = true;
  assert.equal(await fillMihoyoPeriod(pair, ['2026-01', '2026-04']), false);
  box.checked = false;
  label.textContent = '同意声明';
  assert.equal(mihoyoPair(pair[0]), undefined);
});

test('撤销时用户改动任一端，整段实习保留', async () => {
  const { pair, box } = row();
  pair[0].value = '2025-3';
  box.checked = true;
  assert.equal(await clearMihoyoPeriod(pair, input => input !== box), false);
  assert.equal(await clearMihoyoPeriod(pair, input => input !== pair[0]), false);
  box.checked = false;
  pair[1].value = '2026-2';
  assert.equal(await clearMihoyoPeriod(pair, input => input !== pair[1]), false);
  assert.deepEqual(pair.map(input => input.value), ['2025-3', '2026-2']);
});
