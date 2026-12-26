import { trackAddedRow } from './addedRows.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeUserProfile } from '../shared/storage.ts';
import { buildProfileForResume, createResumeProfileSnapshot, removeResumeVariant } from '../shared/resumes.ts';
import { FieldType, type DetectedField, type UserProfile } from '../shared/types.ts';
import { getDateRangeSide } from './formSections.ts';
import { fusionSelection } from './controlSemantics.ts';
import { monthPair, setMonthRange } from './monthRange.ts';
import { withReplyDeadline } from '../shared/message.ts';
import { FormFiller, companyOrder } from './formFiller.ts';
import { withNamePinyin } from '../background/namePinyin.ts';

// 只模拟读取表单所需的 DOM。写入操作由浏览器冒烟测试覆盖。
class Input {
  value = '';
  maxLength = -1;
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

test('拼音拆分支持复姓，多音字需要额外依据，手填拼写始终保留', () => {
  const data = profile();
  data.personal.name = '欧阳明';
  assert.equal(withNamePinyin(data).personal.lastNamePinyin, 'Ouyang');
  assert.equal(withNamePinyin(data).personal.firstNamePinyin, 'Ming');
  assert.equal(data.personal.lastNamePinyin, undefined);
  data.personal.name = '张小强';
  assert.equal(withNamePinyin(data).personal.firstNamePinyin, undefined);
  data.personal.email = 'zhang.xiaoqiang_12@example.org';
  assert.equal(withNamePinyin(data).personal.firstNamePinyin, 'Xiaoqiang');
  data.personal.firstNamePinyin = 'Alex';
  assert.equal(withNamePinyin(data).personal.firstNamePinyin, 'Alex');
  assert.equal(withNamePinyin(data).personal.lastNamePinyin, undefined);
});

test('个人信息各取独立的值，不把主页、昵称、拼音或自我描述当成姓名和简历附件', () => {
  const fields = card('基本信息', FieldType.LAST_NAME_PINYIN, FieldType.FIRST_NAME_PINYIN, FieldType.NICKNAME,
    FieldType.HOMETOWN, FieldType.HOMEPAGE, FieldType.PORTFOLIO_URL, FieldType.SELF_EVALUATION);
  const data = profile();
  Object.assign(data.personal, {
    name: '张明', lastNamePinyin: 'Zhang', firstNamePinyin: 'Ming', nickname: '星星', hometown: '四川省成都市',
    homepage: 'https://example.com', portfolioUrl: 'https://example.org/demo', selfEvaluation: '我的介绍',
  });
  const preview = () => new FormFiller().buildFillPreview(fields, data).map(item => item.value);
  assert.deepEqual(preview(), ['Zhang', 'Ming', '星星', '四川省成都市', 'https://example.com', 'https://example.org/demo', '我的介绍']);
  data.personal.homepage = 'javascript:alert(1)';
  data.personal.portfolioUrl = '不是链接';
  assert.deepEqual(preview(), ['Zhang', 'Ming', '星星', '四川省成都市', '我的介绍']);
});

test('两所学校和两家公司按已有行反序回填，工作地点不借用总部或另一段经历', () => {
  const data = profile({ school: '甲大学', schoolAddress: '上海市' }, { school: '乙大学', schoolAddress: '广州市' });
  const edu = (name: string) => {
    const fields = card('教育经历', FieldType.SCHOOL, FieldType.SCHOOL_ADDRESS);
    fields[0].element.value = name;
    return fields;
  };
  data.experience = ['甲公司', '乙公司'].map((company, i) => ({
    id: String(i), company, position: '研发', startDate: '', endDate: '', description: '',
    industry: i ? '零售' : '物流', workLocation: i ? '杭州市' : '',
  }));
  const job = (name: string) => {
    const fields = card('实习经历', FieldType.COMPANY, FieldType.INDUSTRY, FieldType.WORK_LOCATION);
    fields[0].element.value = name;
    return fields;
  };
  const fields = [...edu('乙大学'), ...edu('甲大学'), ...job('乙公司'), ...job('甲公司')];
  const filler = new FormFiller();
  assert.deepEqual(filler.buildFillPreview(fields, data).map(item => item.value),
    ['广州市', '上海市', '零售', '杭州市', '物流']);
  fields[1].element.value = '已有校区';
  fields[4].element.value = '另一家公司';
  assert.deepEqual(filler.buildFillPreview(fields, data).map(item => item.value), ['上海市', '物流']);
});

test('米哈游学校所在地与行业按已知名称精确匹配，工作地点须明确', t => {
  Object.assign(globalThis, { location: new URL('https://jobs.mihoyo.com/#/campus/resume/position/edit/123') });
  t.after(() => { Reflect.deleteProperty(globalThis, 'location'); });
  const preview = (fields: DetectedField[], data: UserProfile) =>
    new FormFiller().buildFillPreview(fields, data).map(item => item.value);
  const education = profile({ school: '北京邮电大学' }, { school: '乙大学' });
  const schools = [...card('教育经历', FieldType.SCHOOL_ADDRESS), ...card('教育经历', FieldType.SCHOOL_ADDRESS)];
  assert.deepEqual(preview(schools, education), ['北京市']);
  education.education[1].schoolAddress = '南京市';
  assert.deepEqual(preview(schools, education), ['北京市', '南京市']);

  const internship = profile();
  internship.experience = [{ id: 'a', company: '快手', position: '实习', startDate: '', endDate: '', description: '' }];
  const job = card('实习经历', FieldType.COMPANY, FieldType.INDUSTRY, FieldType.WORK_LOCATION);
  assert.deepEqual(preview(job, internship), ['快手', '互联网']);
  internship.experience[0].workLocation = '上海市';
  assert.deepEqual(preview(job, internship), ['快手', '互联网', '上海市']);
  job[0].element.value = '快手';
  job[1].element.value = '已有行业';
  assert.deepEqual(preview(job, internship), ['上海市']);
  job[1].element.value = '';
  internship.experience[0].industry = '文化传媒';
  assert.deepEqual(preview(job, internship), ['文化传媒', '上海市']);
  delete internship.experience[0].industry;
  location.hash = '#/other';
  assert.deepEqual(preview(job, internship), ['上海市']);
});

test('米哈游反序的多段实习只给正好匹配的公司补行业，不把相似名称当作同一单位', t => {
  Object.assign(globalThis, { location: new URL('https://jobs.mihoyo.com/#/campus/resume/position/edit/123') });
  t.after(() => { Reflect.deleteProperty(globalThis, 'location'); });
  const data = profile();
  data.experience = ['小红书', '甲公司', '快手工艺厂'].map((company, i) => ({
    company, id: String(i), position: '实习', industry: i === 1 ? '金融' : '', startDate: '', endDate: '', description: '',
  }));
  const fields = ['快手工艺厂', '甲公司', '小红书'].flatMap(company => {
    const row = card('实习经历', FieldType.COMPANY, FieldType.INDUSTRY);
    row[0].element.value = company;
    return row;
  });
  assert.deepEqual(new FormFiller().buildFillPreview(fields, data).map(item => item.value), ['金融', '互联网']);
});

test('自动推断行业须精确核对公司，联动改写公司名时跳过，不受控件顺序影响', async t => {
  Object.assign(globalThis, { location: new URL('https://jobs.mihoyo.com/#/campus/resume/position/edit/123') });
  t.after(() => { Reflect.deleteProperty(globalThis, 'location'); });
  const data = profile();
  data.experience = [{ company: '快手', id: 'a', position: '实习', startDate: '', endDate: '', description: '' }];
  const fields = card('实习经历', FieldType.INDUSTRY, FieldType.COMPANY);
  const [industry, company] = fields.map(item => item.element);
  const filler = new FormFiller();
  for (const other of ['快手（外包）', '其他公司（快手）']) {
    company.value = other;
    assert.deepEqual(filler.buildFillPreview(fields, data), []);
  }
  for (const actual of ['其他公司', '快手']) {
    company.value = '';
    filler['fillField'] = async (element, value) => {
      element.value = element === company ? actual : value;
      return true;
    };
    await filler.fillForm(fields, data);
    assert.equal(industry.value, actual === '快手' ? '互联网' : '');
  }
});

test('米哈游个人主页和自述仅从当前资料取得，独立于作品链接和旧记忆', t => {
  Object.assign(globalThis, { location: new URL('https://jobs.mihoyo.com/#/campus/resume/position/edit/123') });
  t.after(() => { Reflect.deleteProperty(globalThis, 'location'); });
  const data = profile();
  const fields = card('个人信息', FieldType.HOMEPAGE, FieldType.SELF_EVALUATION, FieldType.PORTFOLIO_URL);
  Object.assign(data.personal, { homepage: 'https://github.com/demo-user', jobDirection: '后端开发 / 服务治理', availability: '每周到岗4天' });
  const filler = new FormFiller();
  const preview = () => filler.buildFillPreview(fields, data).map(item => item.value);
  assert.deepEqual(preview(), [data.personal.homepage]);
  data.experience = ['甲公司', '乙公司'].map((company, i) => ({
    company, id: String(i), position: i ? '研发实习生（网关方向）' : '研发实习生（存储方向）',
    startDate: '', endDate: '', description: '不应整段复制工作职责',
  }));
  assert.deepEqual(preview(), [data.personal.homepage, '我在甲公司和乙公司担任研发实习生，分别参与存储和网关相关工作。求职方向为后端开发、服务治理。每周到岗4天。']);
  Object.assign(fields[1].element, { maxLength: 8 });
  assert.deepEqual(preview(), [data.personal.homepage]);
  Object.assign(fields[1].element, { maxLength: -1 });
  fields[0].element.value = 'https://example.org';
  fields[1].element.value = '已有内容';
  assert.deepEqual(preview(), []);
  fields[1].element.value = '';
  location.hash = '#/other';
  assert.deepEqual(preview(), []);
  location.hash = '#/campus/resume/position/edit/123';
  data.personal.selfEvaluation = '本人自述';
  assert.deepEqual(preview(), ['本人自述']);
});

test('选中简历只有意向时，不把设置页旧实习或网站旧答案拼进米哈游自述', t => {
  Object.assign(globalThis, { location: new URL('https://jobs.mihoyo.com/#/campus/resume/position/edit/123') });
  t.after(() => { Reflect.deleteProperty(globalThis, 'location'); });
  const data = profile();
  data.experience = [{ id: 'a', company: '旧单位', position: '开发实习生', description: '', startDate: '', endDate: '' }];
  data.resumes = [{ id: 'new', fileName: 'new.json', fileData: '', fileType: 'json', uploadDate: '', category: '新',
    parsedProfile: createResumeProfileSnapshot({ rawText: '', personal: { jobDirection: '设计', availability: '随时到岗' } }) }];
  const fields = card('个人信息', FieldType.SELF_EVALUATION);
  const filler = new FormFiller();
  const prior = { [filler.getFieldSignature(fields[0].element)]: { value: '旧自述' } } as any;
  assert.deepEqual(filler.buildFillPreview(fields, buildProfileForResume(data, 'new'), prior), []);
});

test('删除默认简历后，仅在选择剩余简历时才用它生成米哈游自述', t => {
  Object.assign(globalThis, { location: new URL('https://jobs.mihoyo.com/#/campus/resume/position/edit/123') });
  t.after(() => { Reflect.deleteProperty(globalThis, 'location'); });
  const data = profile();
  const old = { id: 'old', fileName: 'old.json', fileData: 'old', fileType: 'json', uploadDate: '', category: '旧' };
  data.resume = old;
  data.resumes = [old, { ...old, id: 'new', fileName: 'new.json', fileData: 'new',
    parsedProfile: createResumeProfileSnapshot({
      rawText: '', personal: { jobDirection: '开发', availability: '随时到岗' },
      experience: [{ company: '甲公司', position: '研发实习生' }],
    }),
  }];
  const remaining = removeResumeVariant(data, 'old');
  const fields = card('个人信息', FieldType.SELF_EVALUATION);
  const preview = (id: string | null) => new FormFiller().buildFillPreview(fields, buildProfileForResume(remaining, id));
  assert.deepEqual(preview('new').map(item => item.value), ['我在甲公司担任研发实习生。求职方向为开发。随时到岗。']);
  assert.deepEqual(preview(null), []);
});

test('选中简历时，曾补录的旧公司名和旧结束月不覆盖当前快照', () => {
  const fields = card('实习经历', FieldType.COMPANY, FieldType.END_DATE);
  const data = profile();
  data.experience = [{ id: 'a', company: '甲单位', position: '研发', description: '', startDate: '2025-01', endDate: '2025-07' }];
  data.resume = { parsedProfile: { experience: data.experience } } as any;
  const filler = new FormFiller();
  const prior = Object.fromEntries(fields.map(({ element }, i) => [
    filler.getFieldSignature(element), { value: i ? '至今' : '旧公司' },
  ])) as any;
  assert.deepEqual(filler.buildFillPreview(fields, data, prior).map(item => item.value), ['甲单位', '2025-07']);
  assert.equal(filler.getLearnedValue({ profilePath: 'experience[1].endDate', value: '至今' } as any, data), '');
});

test('教育行按新版学校和专业填写，不沿用旧简历相同行号的答案', () => {
  const fields = card('教育背景', FieldType.SCHOOL, FieldType.MAJOR);
  const data = profile({ school: '甲大学', major: '计算机' });
  data.resume = { parsedProfile: { education: data.education } } as any;
  const filler = new FormFiller();
  const prior = Object.fromEntries(fields.map(({ element }) => [
    filler.getFieldSignature(element), { value: '旧答案' },
  ])) as any;
  assert.deepEqual(filler.buildFillPreview(fields, data, prior).map(item => item.value), ['甲大学', '计算机']);
});

test('选择新版后技能和自我评价不读旧记忆，所选版本未解析时也不猜', () => {
  const fields = card('个人信息', FieldType.SKILLS, FieldType.SELF_EVALUATION);
  const data = profile();
  const filler = new FormFiller();
  const prior = Object.fromEntries(fields.map(({ element }) => [
    filler.getFieldSignature(element), { value: '旧答案' },
  ])) as any;
  data.skills = ['新版技能'];
  data.resume = { parsedProfile: { skills: data.skills } } as any;
  assert.deepEqual(filler.buildFillPreview(fields, data, prior).map(item => item.value), ['新版技能']);
  data.skills = [];
  data.resume = { id: 'new' } as any;
  data.resumes = [{ id: 'old' }, data.resume] as any;
  assert.deepEqual(filler.buildFillPreview(fields, data, prior), []);
  assert.equal(filler.getLearnedValue({ profilePath: 'personal.selfEvaluation', value: '旧评价' } as any, data), '');
});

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

test('按学校分配学院与排名，缺失满分时不把单个绩点填进分数比', () => {
  const fields = ['本科', '硕士'].flatMap(level =>
    card(level, FieldType.SCHOOL, FieldType.COLLEGE, FieldType.RANKING, FieldType.GPA));
  fields[0].element.value = '乙大学';
  fields[4].element.value = '甲大学';
  const gpa = fields[3].element;
  const attr = gpa.getAttribute.bind(gpa);
  gpa.getAttribute = key => key === 'placeholder' ? '实际绩点分数/绩点满分分数' : attr(key);
  const data = profile(
    { school: '甲大学', degree: '硕士', college: '甲学院', ranking: '前10%', gpa: '3.7' },
    { school: '乙大学', degree: '本科', college: '乙学院', ranking: '前20%', gpa: '3.6' },
  );
  const preview = () => new FormFiller().buildFillPreview(fields, data).map(item => item.value);
  assert.deepEqual(preview(), ['乙学院', '前20%', '甲学院', '前10%', '3.7']);
  fields[0].element.value = '另一所大学';
  assert.deepEqual(preview(), ['甲学院', '前10%', '3.7']);
});

test('下拉框中的空搜索框不覆盖已选学校、学院，空学院仍按学校补全', () => {
  const data = profile(
    { school: '甲大学', degree: '硕士', college: '甲学院' },
    { school: '乙大学', degree: '本科', college: '乙学院' },
  );
  const fields = [...card('本科', FieldType.SCHOOL, FieldType.COLLEGE),
    ...card('硕士', FieldType.SCHOOL, FieldType.COLLEGE)];
  for (const [i, textContent] of ['乙大学', '已选学院', '甲大学', '请选择学院'].entries()) {
    const element = fields[i].element;
    const trigger = { textContent, matches: () => true, querySelectorAll: () => [element] };
    element.closest = (selector: string) => selector.startsWith('button,') ? trigger as any : null;
  }
  assert.deepEqual(new FormFiller().buildFillPreview(fields, data).map(item => item.value), ['甲学院']);
});

test('项目和实习分栏时，每段日期、角色与描述均跟随本行主字段', () => {
  const data = normalizeUserProfile({
    experience: [
      { company: '实习甲', position: '甲职位', description: '甲职责' },
      { company: '实习乙', position: '乙职位', description: '乙职责' },
    ],
    projects: [{ name: '项目甲', role: '负责人', description: '项目描述甲', startDate: '2025-06', endDate: '2025-07' }],
  } as UserProfile);
  const job = card('实习经历', FieldType.COMPANY, FieldType.POSITION, FieldType.DESCRIPTION);
  const project = card('项目经历', FieldType.PROJECT_NAME, FieldType.PROJECT_ROLE,
    FieldType.PROJECT_START_DATE, FieldType.PROJECT_END_DATE, FieldType.PROJECT_DESCRIPTION);
  for (const fields of [job, project]) {
    const row = fields[0].element.parentElement!;
    Object.assign(row, { matches: () => false, textContent: '说明'.repeat(350),
      contains: (element: Element) => fields.some(field => field.element === element) });
    for (const { element } of fields) Object.assign(element, { parentElement: {
      children: [], parentElement: row, contains: (other: Element) => element === other,
      matches: () => false, getAttribute: () => null,
    } });
  }
  const preview = new FormFiller().buildFillPreview([...job, ...project], data);
  assert.deepEqual(preview.map(item => item.value),
    ['实习甲', '甲职位', '甲职责', '项目甲', '负责人', '2025-06', '2025-07', '项目描述甲']);
});

test('同名日期按一组起止时间区分两端，不跨无关日期猜测', () => {
  const controls = ['选择日期', '选择日期'].map(placeholder => ({
    placeholder, getAttribute: () => placeholder, closest: () => null, getClientRects: () => [1],
  }));
  const container = { textContent: '起止时间 - 至今', querySelectorAll: () => controls };
  const pair = controls.map(input => Object.assign(input, { parentElement: container })) as unknown as HTMLInputElement[];
  assert.deepEqual(pair.map(getDateRangeSide), ['start', 'end']);
  container.textContent = '出生日期 证件有效期';
  assert.deepEqual(pair.map(getDateRangeSide), [undefined, undefined]);
});

test('空项目模块只预览添加按钮，禁用、保存、投递和提交按钮不得操作', () => {
  const data = profile();
  data.projects = [{ name: '甲项目' }] as UserProfile['projects'];
  class Button {
    form = {};
    textContent = '添加';
    type = 'button';
    getClientRects() { return [1]; }
    getAttribute() { return null; }
    closest() { return null; }
    matches() { return false; }
    click() { assert.fail('预览不能点击按钮'); }
  }
  const button = new Button();
  const heading = { tagName: 'LEGEND', textContent: '项目经历' };
  const module = {
    children: [heading], textContent: '项目经历 添加',
    getAttribute: () => null, getClientRects: () => [1],
    querySelector: () => heading,
    querySelectorAll: (selector: string) => selector.startsWith('button') ? [button] : [],
  };
  Object.assign(globalThis, { HTMLButtonElement: Button });
  Object.assign(document, { querySelectorAll: (selector: string) => selector.startsWith('button') ? [button] : [module] });
  const preview = () => new FormFiller().previewDynamicSections(data);
  assert.deepEqual(preview(), ['项目经历 · 甲项目']);
  for (const label of ['保存', '添加并投递', '添加项目附件', '新增教育经历']) {
    button.textContent = label;
    assert.deepEqual(preview(), []);
  }
  button.textContent = '添加';
  button.type = 'submit';
  assert.deepEqual(preview(), []);
  button.type = 'button';
  button.matches = () => true;
  assert.deepEqual(preview(), []);
});

test('已有公司先占位，简称命中后补另一家，多义简称及陌生公司不猜', () => {
  const jobs = ['甲科技有限公司（甲工）', '乙出行有限公司（乙行）'];
  assert.deepEqual(companyOrder(['', '甲工'], jobs), [1, 0]);
  assert.deepEqual(companyOrder(['北京乙行科技有限公司'], jobs), [1, 0]);
  assert.deepEqual(companyOrder(['乙行', ''], jobs), [1, 0]);
  assert.deepEqual(companyOrder(['完全不同', ''], jobs), [-1, -1]);
  assert.deepEqual(companyOrder(['甲工', ''], [...jobs, '甲服务（甲工）']), [-1, -1]);
  assert.deepEqual(companyOrder(['北京星云无线发展有限公司', ''], [jobs[0], '北京星云无限发展有限公司']), [-1, 0]);
  assert.deepEqual(companyOrder(['北京星云新材料公司', ''], [jobs[0], '北京星云新能源有限公司']), [-1, -1]);
});

test('实习顺序颠倒，已有公司只补对应描述，第二行不复用第一行', () => {
  const data = normalizeUserProfile({ experience: [
    { company: '甲公司', description: '甲职责' }, { company: '乙公司', description: '乙职责' },
  ] } as UserProfile);
  const row = () => card('实习经历', FieldType.COMPANY, FieldType.DESCRIPTION);
  const fields = [...row(), ...row()];
  fields[0].element.value = '乙公司';
  assert.deepEqual(new FormFiller().buildFillPreview(fields, data).map(item => item.value), ['乙职责', '甲公司', '甲职责']);
});

test('学校提示与临时搜索词均不算已选，标签回显才算已选', () => {
  let textContent = '务必输入学校全称，国内请使用中文';
  const select = {
    querySelector: (selector: string) => selector === '.next-select-values' ? { textContent } : null,
    querySelectorAll: () => [],
  };
  const input = Object.assign(new Input('school', {}), { value: '甲学校', closest: () => select });
  assert.equal(fusionSelection(input as unknown as HTMLInputElement), '');
  textContent = '乙学校';
  assert.equal(fusionSelection(input as unknown as HTMLInputElement), '乙学校');
});

test('官网双月历只匹配同组起止日期，已有值及不完整区间禁止点击', async () => {
  const locationBefore = Object.getOwnPropertyDescriptor(globalThis, 'location');
  try {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { hostname: 'campus-talent.alibaba.com' } });
    const parent = { querySelectorAll: (): HTMLInputElement[] => pair };
    const pair: HTMLInputElement[] = ['起始日期', '结束日期'].map(placeholder => ({
      parentElement: parent, matches: () => true, placeholder, value: '', click: () => assert.fail('不得打开日历'),
    } as unknown as HTMLInputElement));
    assert.deepEqual(monthPair(pair[0]), pair);
    assert.equal(await setMonthRange(pair, ['2025-02', '']), false);
    assert.equal(await setMonthRange(pair, ['2025-08', '2025-02']), false);
    pair[0].value = '2024-01';
    assert.equal(await setMonthRange(pair, ['2025-02', '2025-09']), false);
    pair.push(pair[1]);
    assert.equal(monthPair(pair[0]), undefined);
  } finally {
    if (locationBefore) Object.defineProperty(globalThis, 'location', locationBefore);
    else Reflect.deleteProperty(globalThis, 'location');
  }
});

test('消息超时只结束等待，不重发填写操作，正常返回不受影响', async () => {
  let calls = 0;
  const slow = () => { calls++; return new Promise(() => {}); };
  await assert.rejects(withReplyDeadline(slow(), 8, '先核对页面'), /先核对页面/);
  assert.equal(calls, 1);
  assert.equal(await withReplyDeadline(Promise.resolve(7), 100, '超时'), 7);
});

test('两段教育连续填写，首段预回显后仍须确认并关闭弹层，不能点到表单提交', async () => {
  const originalQuery = document.querySelectorAll;
  const style = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle');
  const visible = { getClientRects: () => [1], matches: () => false, isConnected: true };
  let open = false;
  let confirmations = 0;
  const editors = [0, 1].map(() => ({ ...visible, value: '' }));
  const confirm = {
    ...visible, textContent: '确定', getAttribute: () => null,
    click: () => { confirmations++; open = false; },
  };
  const submit = { ...confirm, form: {}, type: 'submit', click: () => assert.fail('不应提交') };
  const buttons = [submit, confirm, { ...visible, textContent: '2024' }, { ...visible, textContent: '2025' }];
  const fill = async () => {
    const pair = [0, 1].map(() => ({
      ...visible, value: '', click: () => { open = true; editors.forEach(input => { input.value = ''; }); },
    }));
    const tables = ['2024-09', '2025-06'].map((date, i) => ({
      querySelectorAll: () => [{
        ...visible, textContent: i ? '6月' : '9月',
        click: () => { pair[i].value = editors[i].value = date; },
      }],
    }));
    const panel = {
      ...visible, contains: () => true,
      querySelectorAll: (selector: string) => selector === 'table' ? tables : buttons,
    };
    editors.forEach(input => Object.assign(input, { parentElement: panel }));
    return setMonthRange(pair as unknown as HTMLInputElement[], ['2024-09', '2025-06']);
  };
  try {
    Object.assign(globalThis, { getComputedStyle: () => ({ visibility: 'visible' }) });
    Object.assign(document, { querySelectorAll: () => open ? editors : [] });
    assert.equal(await fill(), true);
    assert.equal(await fill(), true);
    assert.equal(confirmations, 2);
    assert.equal(open, false);
  } finally {
    document.querySelectorAll = originalQuery;
    if (style) Object.defineProperty(globalThis, 'getComputedStyle', style);
    else Reflect.deleteProperty(globalThis, 'getComputedStyle');
  }
});

test('不能撤掉用户后来编辑的新增行，也不能删同模块旧行', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const button = Object.getOwnPropertyDescriptor(globalThis, 'HTMLButtonElement');
  const element = () => Object.assign(new Input('', {}), {
    addEventListener() {}, removeEventListener() {},
  }) as unknown as HTMLInputElement;
  const old = element();
  const added = [element(), element()];
  let deletes = 0;
  const action = (contents: HTMLInputElement[]) => ({
    textContent: '删除这段经历', getClientRects: () => [1], matches: () => false,
    closest: () => null, querySelector: () => null, getAttribute: () => null,
    parentElement: { contains: (input: HTMLInputElement) => contents.includes(input) },
    click: () => { assert.ok(!contents.includes(old)); deletes++; },
  });
  const module = {
    isConnected: true, contains: () => true, querySelectorAll: (selector: string) =>
      selector.startsWith('input') ? [old, ...added] : [action([old]), action(added)],
  } as unknown as HTMLElement;
  try {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { hostname: 'zhaopin.meituan.com' } });
    Object.assign(globalThis, { HTMLButtonElement: class {} });
    const row = trackAddedRow(module, [old]);
    added[0].value = '用户后来填的公司';
    assert.equal(row?.remove(), false);
    assert.equal(deletes, 0);
    added[0].value = '';
    // 替换空白教育行前，新空行失效时不能删除目标行。
    assert.equal(trackAddedRow(module, [old], () => false)?.remove(), false);
    assert.equal(deletes, 0);
    assert.equal(trackAddedRow(module, [old])?.remove(), true);
    assert.equal(deletes, 1);
  } finally {
    if (button) Object.defineProperty(globalThis, 'HTMLButtonElement', button);
    else Reflect.deleteProperty(globalThis, 'HTMLButtonElement');
    if (original) Object.defineProperty(globalThis, 'location', original);
    else Reflect.deleteProperty(globalThis, 'location');
  }
});

test('网申月份兼容多种格式，只接受明确的至今、完整且有效的日期', async () => {
  const { normalizedPeriod } = await import('./campusDates.ts');
  assert.deepEqual(normalizedPeriod('2024年9月', '2026.6'), ['2024-09', '2026-06']);
  assert.deepEqual(normalizedPeriod('2026/3', 'present'), ['2026-03', '至今']);
  assert.deepEqual(normalizedPeriod('2026-03', '至今'), ['2026-03', '至今']);
  for (const invalid of ['', '待确认', '2026', '2026-13', '2026-02-30', '2024-09']) {
    assert.equal(normalizedPeriod('2025-01', invalid), undefined);
  }
});

test('既有日期不能被覆盖，也不能勾选不同经历或声明的复选框', async () => {
  const { presentCheckbox, fillCampusPeriod } = await import('./campusDates.ts');
  const box = (textContent: string) => ({ closest: () => ({ textContent }), click: () => assert.fail() });
  const current = box('至今');
  const options = [box('同意声明'), current];
  let starts = 1;
  const parentElement = {
    contains: () => true,
    querySelectorAll: (s: string) => s.includes('placeholder') ? Array(starts) : options,
  };
  const pair = ['2025-03', ''].map(value => ({ value, parentElement, isConnected: true })) as unknown as HTMLInputElement[];
  assert.equal(presentCheckbox(pair), current);
  assert.equal(await fillCampusPeriod(pair, ['2026-03', '至今'], current as unknown as HTMLInputElement), false);
  starts++;
  assert.equal(presentCheckbox(pair), undefined);
  starts--;
  options.push(box('至今'));
  assert.equal(presentCheckbox(pair), undefined);
});

test('阿里撤销只接受新增经历的完整提示，拒绝不可逆删除和提交按钮', async () => {
  const { removalConfirmation } = await import('./addedRows.ts');
  const buttons = ['确定', '取消'].map(textContent => ({
    textContent, type: 'button', disabled: false, closest: () => null, getClientRects: () => [1],
  }));
  const dialog = (text: string) => ({ textContent: text + ' 确定 取消', querySelectorAll: () => buttons }) as unknown as HTMLElement;
  assert.equal(removalConfirmation(dialog('确认要删除本项吗？')), buttons[0]);
  assert.equal(removalConfirmation(dialog('确认永久删除简历？')), undefined);
  buttons[0].type = 'submit';
  assert.equal(removalConfirmation(dialog('确认要删除本项吗？')), undefined);
});

test('至今只在月历关闭后按主表单的两端和本行复选框核验', async () => {
  const { ongoingMonthVisible } = await import('./monthRange.ts');
  const originalQuery = document.querySelectorAll;
  const style = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle');
  const pair = ['2026-03', ''].map(value => ({ value, isConnected: true, getAttribute: () => null })) as HTMLInputElement[];
  const box = { checked: true, isConnected: true } as HTMLInputElement;
  const matches = () => ongoingMonthVisible(pair, box, '2026-03');
  try {
    const panel = { matches: () => false, contains: () => true, querySelectorAll: (s: string) =>
      s === 'table' ? [{}, {}] : [{ textContent: '确定', getClientRects: () => [1] }] };
    const editor = { parentElement: panel, getClientRects: () => [1] };
    Object.assign(globalThis, { getComputedStyle: () => ({ visibility: 'visible' }) });
    Object.assign(document, { querySelectorAll: () => [editor, editor] });
    assert.equal(matches(), false);
    Object.assign(document, { querySelectorAll: () => [] });
    assert.equal(matches(), true);
    pair[1].value = '2026-06';
    assert.equal(matches(), false);
    pair[1].value = '';
    box.checked = false;
    assert.equal(matches(), false);
  } finally {
    Object.assign(document, { querySelectorAll: originalQuery });
    if (style) Object.defineProperty(globalThis, 'getComputedStyle', style);
    else Reflect.deleteProperty(globalThis, 'getComputedStyle');
  }
});

function educationTemplate() {
  let selection = '';
  let hidden = false;
  const fields = Array.from({ length: 12 }, (_, i) => Object.assign(new Input('', {}), {
    getClientRects: () => [1],
    getAttribute: (key: string) => key === 'placeholder' ? ['请选择', '起始日期', '结束日期', '学校全称'][i] : null,
    closest: (selector: string) => i === 0 && selector.startsWith('.next-select') ? {
      querySelectorAll: () => [], querySelector: (q: string) => q === '.next-select-values' ? { textContent: selection } : null,
    } : null,
  })) as unknown as HTMLInputElement[];
  const row = { querySelectorAll: () => fields, querySelector: () => hidden ? {} : null } as unknown as HTMLElement;
  return { fields, row, select: (value: string) => { selection = value; }, hide: (value: boolean) => { hidden = value; } };
}

test('阿里只允许替换整行空白且结构匹配的教育占位行，保留已有选择、手填和隐藏字段', async () => {
  const { blankEducation } = await import('./aliEducationUndo.ts');
  const { fields, row, select, hide } = educationTemplate();
  assert.equal(blankEducation(row), true);
  select('硕士');
  assert.equal(blankEducation(row), false);
  assert.equal(blankEducation(row, fields[0]), true);
  assert.equal(blankEducation(row, fields[1]), false);
  fields[4].value = '手填院系';
  assert.equal(blankEducation(row, fields[0]), false);
  fields[4].value = '';
  hide(true);
  assert.equal(blankEducation(row, fields[0]), false);
  hide(false);
  fields.pop();
  assert.equal(blankEducation(row, fields[0]), false);
});

test('阿里原空行不属于这次填写、已被手改或已切换页面时，不添加替换行', async () => {
  const { captureAliEducation } = await import('./aliEducationUndo.ts');
  const prior = ['document', 'window', 'location'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const template = educationTemplate();
  const add = { textContent: '添加教育情况', type: 'button', getClientRects: () => [1], closest: () => null,
    click: () => assert.fail('不应添加空行') };
  const module = { isConnected: true, contains: () => true, querySelector: () => null,
    querySelectorAll: (selector: string) => selector === 'button' ? [add] : [template.row] };
  const page = new URL('https://campus-talent.alibaba.com/personal/resume');
  let onKey: (event: object) => void = () => assert.fail();
  try {
    const frame = { get top() { return this; } };
    Object.assign(globalThis, { location: page, window: frame,
      document: { querySelectorAll: () => [module], addEventListener(type: string, listener: typeof onKey) {
        if (type === 'keydown') onKey = listener;
      } } });
    const original = captureAliEducation()!;
    template.select('硕士');
    assert.equal(await original.restore(() => false), 'unchanged');
    onKey({ isTrusted: true, composedPath: () => [] });
    assert.equal(await original.restore(() => true), 'unchanged');
    assert.equal(captureAliEducation(), undefined);
    template.select('');
    const next = captureAliEducation()!;
    template.select('硕士');
    page.hash = 'other';
    assert.equal(await next.restore(() => true), 'unchanged');
    next.dispose();
  } finally {
    for (const [key, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
