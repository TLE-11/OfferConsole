import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeUserProfile } from '../shared/storage.ts';
import { FieldType, type DetectedField, type UserProfile } from '../shared/types.ts';
import { FormFiller } from './formFiller.ts';

// 只模拟读取表单所需的 DOM。写入操作由浏览器冒烟测试覆盖。
class Input {
  value = '';
  id = '';
  type = 'text';
  isConnected = true;
  constructor(public name: string, public parentElement: object) {}
  getRootNode() { return document; }
  closest() { return null; }
  getAttribute(key: string) {
    return key === 'aria-label' || key === 'name' ? this.name : null;
  }
}

class Select extends Input {
  selectedOptions: { text: string }[] = [];
}

Object.assign(globalThis, { HTMLInputElement: Input, HTMLSelectElement: Select, document: { body: {} } });

function card(title: string, ...types: FieldType[]): DetectedField[] {
  const block = {
    children: [{ tagName: 'LEGEND', textContent: title }],
    getAttribute: () => null,
    matches: () => true,
    contains: (element: Input) => element.parentElement === block,
  };
  return types.map(fieldType => ({
    element: new Input(fieldType, block) as unknown as HTMLInputElement,
    fieldType, confidence: 1, value: '',
  }));
}

function profile(...education: Partial<UserProfile['education'][number]>[]): UserProfile {
  return normalizeUserProfile({ education } as UserProfile);
}

test('缺少对应层次时预览和快填都留空，保留人工复核且不再让 AI 猜测', async () => {
  const filler = new FormFiller();
  const fields = card('硕士研究生教育经历', FieldType.SCHOOL, FieldType.DEGREE, FieldType.EDUCATION_TYPE);
  const data = profile({ school: '甲大学', degree: '本科' });
  const learned = {
    [filler.getFieldSignature(fields[0].element)]: { value: '甲大学' },
  } as any;
  assert.deepEqual(filler.buildFillPreview(fields, data, learned), []);
  await filler.fillForm(fields, data, learned);
  assert.equal(filler.getLastFailures().length, 3);
  assert.ok(fields.every(field => !field.element.value && !filler.canAutoFillField(field.element)));
});

test('混合层次按各自顺序分配整行，已填行占用记录，同层次不足时不复用第一条', () => {
  const row = (level: string) => card(level, FieldType.SCHOOL, FieldType.MAJOR);
  const fields = [...row('本科'), ...row('硕士'), ...row('硕士'), ...row('硕士')];
  fields[2].element.value = '甲大学';
  const data = profile(
    { school: '甲大学', major: '甲专业', degree: '硕士' },
    { school: '乙大学', major: '乙专业', degree: '本科' },
    { school: '丙大学', major: '丙专业', degree: '硕士' },
  );
  const items = new FormFiller().buildFillPreview(fields, data);
  assert.deepEqual(items.map(item => item.value), ['乙大学', '乙专业', '甲专业', '丙大学', '丙专业']);
});

test('未标层次的行只使用未分配记录，不挤占后续明确标注的本科行', () => {
  const fields = [
    ...card('教育经历', FieldType.SCHOOL, FieldType.MAJOR),
    ...card('本科教育经历', FieldType.SCHOOL, FieldType.MAJOR),
  ];
  const data = profile({ school: '甲大学', degree: '本科' }, { school: '乙大学', degree: '硕士' });
  assert.deepEqual(new FormFiller().buildFillPreview(fields, data).map(item => item.value), ['乙大学', '甲大学']);
});

test('已选学历约束整行，和标题冲突时不猜测学校', () => {
  const filler = new FormFiller();
  const data = profile({ school: '甲大学', degree: '本科' }, { school: '乙大学', degree: '硕士' });
  const fields = card('教育经历', FieldType.SCHOOL, FieldType.DEGREE);
  fields[1].element.value = '硕士研究生';
  assert.deepEqual(filler.buildFillPreview(fields, data).map(item => item.value), ['乙大学']);
  const conflict = card('本科教育经历', FieldType.SCHOOL, FieldType.DEGREE);
  conflict[1].element.value = '硕士研究生';
  assert.deepEqual(filler.buildFillPreview(conflict, data), []);
});

test('先为手填学校保留匹配的整段资料，其他行再按顺序分配', () => {
  const row = () => card('教育经历', FieldType.SCHOOL, FieldType.DEGREE, FieldType.MAJOR);
  const data = profile(
    { school: '甲大学', degree: '本科', major: '计算机' },
    { school: '乙大学', degree: '硕士', major: '软件工程' },
  );
  const filler = new FormFiller();
  const manual = row();
  manual[0].element.value = '乙大学';
  assert.deepEqual(filler.buildFillPreview(manual, data).map(item => item.value), ['硕士研究生', '软件工程']);
  manual[0].element.value = '甲大学';
  assert.deepEqual(filler.buildFillPreview([...row(), ...manual], data).map(item => item.value),
    ['乙大学', '硕士研究生', '软件工程', '本科', '计算机']);
  manual[1].element.value = '硕士';
  assert.deepEqual(filler.buildFillPreview(manual, data), []);
  manual[0].element.value = '未知大学';
  assert.deepEqual(filler.buildFillPreview(manual, data), []);
});

test('学校下拉框使用已选文字，同校多段经历只有在学历能区分时才填', () => {
  const data = profile(
    { school: '甲大学', degree: '本科', major: '计算机' },
    { school: '甲大学', degree: '硕士', major: '软件工程' },
  );
  const fields = card('教育经历', FieldType.SCHOOL, FieldType.DEGREE, FieldType.MAJOR);
  fields[0].element = Object.assign(new Select('school', fields[0].element.parentElement!), {
    value: 'school-107', selectedOptions: [{ text: '甲大学' }],
  }) as unknown as HTMLSelectElement;
  const filler = new FormFiller();
  assert.deepEqual(filler.buildFillPreview(fields, data), []);
  fields[1].element.value = '硕士';
  assert.deepEqual(filler.buildFillPreview(fields, data).map(item => item.value), ['软件工程']);
});

test('只允许添加硕士的空模块不会为了本科资料新增空行，预览与填充一致', async () => {
  const heading = { tagName: 'LEGEND', textContent: '硕士研究生教育经历' };
  const module = {
    children: [heading],
    getAttribute: () => null,
    getClientRects: () => [1],
    querySelector: () => heading,
    querySelectorAll: () => { throw new Error('不应查找添加按钮'); },
  };
  Object.assign(document, { querySelectorAll: () => [module] });
  const filler = new FormFiller();
  const data = profile({ school: '甲大学', degree: '本科' });
  assert.deepEqual(filler.previewDynamicSections(data), []);
  await filler.prepareDynamicSections(data);
});

test('没有填写学习形式、学院和学位时不从学校或学历推断，明确保存的值正常填入', () => {
  const fields = card('本科', FieldType.COLLEGE, FieldType.EDUCATION_TYPE, FieldType.ACADEMIC_DEGREE);
  const data = profile({ school: '北京大学', major: '计算机科学与技术', degree: '本科' });
  const filler = new FormFiller();
  assert.deepEqual(filler.buildFillPreview(fields, data), []);
  data.education[0].college = '甲学院';
  data.education[0].educationType = '自考';
  data.education[0].academicDegree = '工学学士';
  assert.deepEqual(filler.buildFillPreview(fields, data).map(item => item.value), ['甲学院', '自考', '工学学士']);
});
