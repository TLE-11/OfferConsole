import assert from 'node:assert/strict';
import test from 'node:test';
import { NLPHelper } from './nlpHelper.ts';

/**
 * 取自真实简历（Canva 导出 PDF）的文本结构：
 * 章节标题独立成行，个人信息无标签并排在页眉，
 * 学校/公司行把多个字段挤在一行，长描述被硬换行拆开。
 */
const RESUME = [
  '中共党员 2002年5月',
  '张明 zhangming@example.com 13812345678',
  '教育经历',
  '北京师范大学 理论经济学专业 · 硕士 2024/09 - 2027/06',
  '中国人民大学 劳动经济学专业 · 本科 2020/09 - 2024/06',
  '实习经历',
  '科大讯飞 AI产品经理 2026/03 - 2026/06',
  '产品迭代与功能优化：参与多模态医疗Agent产品从0到1的搭建、规划与迭代，推动产品体验持续优',
  '化。',
  '美团快驴 数据运营 2025.10-2026.01',
  '数据支持与看板搭建：独立承担业务数据支持工作，编写SQL完成数据提取与清洗。',
  '国务院发展研究中心大数据研究院 产品经理 2025.06-2025.09',
  '产品更新与迭代：深度参与大数据可视化平台的更新与迭代。',
  '校园经历',
  '参与大学生创业训练计划，负责市场分析与财务模块，获得国家级结项。',
  '专业技能',
  '运用SQL、Python、Stata、SPSS进行数据提取、清洗和分析。',
  '常用办公软件：Excel、Word、PowerPoint等。',
  '自我评价',
  '本人性格开朗乐观，热情待人，有强烈的责任心。',
].join('\n');

test('按章节标题切分简历', () => {
  const kinds = NLPHelper.splitSections(RESUME).map(s => s.kind);
  assert.deepEqual(kinds, [
    'basic', 'education', 'experience', 'campus', 'skills', 'selfEvaluation',
  ]);
});

test('提取无标签的个人信息', () => {
  const personal = NLPHelper.parseResumeText(RESUME).personal!;
  assert.equal(personal.name, '张明');
  assert.equal(personal.politicalStatus, '中共党员');
  assert.equal(personal.birthDate, '2002-05');
  assert.equal(personal.phone, '13812345678');
  assert.equal(personal.email, 'zhangming@example.com');
});

test('同一行的出生日期和电话会分别提取', () => {
  const personal = NLPHelper.extractLabeledFields(
    '出生日期：2002.9 电话：17684515539\n邮箱：candidate@example.com',
  );
  assert.equal(personal.birthDate, '2002-09');
  assert.equal(personal.phone, '17684515539');
  assert.equal(personal.email, 'candidate@example.com');
});

test('仅在电话和微信共用标签时复用手机号', () => {
  for (const label of ['电话/微信', '手机 ／ 微信号', '手机号、微信']) {
    const personal = NLPHelper.parseResumeText(label + '：13812345678 | candidate@example.com').personal!;
    assert.equal(personal.wechat, '13812345678');
    assert.equal(personal.phone, personal.wechat);
  }
  assert.equal(NLPHelper.parseResumeText('电话：13812345678').personal?.wechat, undefined);
});

test('教育及实习起止日期不作出生日期，不能把两位月份截成 0', () => {
  for (const line of ['甲大学 本科 2021.09 - 2025.06', '乙公司 2025年12月至今', '乙公司 2025/11 to 2026/09', '2025-00']) {
    assert.equal(NLPHelper.extractUnlabeledFields(line).birthDate, undefined);
  }
  assert.equal(NLPHelper.parseResumeText('张明\n教育经历\n甲大学 2024.09').personal?.birthDate, undefined);
  assert.equal(NLPHelper.parseResumeText('张明 2002年12月\n教育经历\n甲大学 2024.09').personal?.birthDate, '2002-12');
});

test('微信字段不会收录紧随其后的手机号和邮箱', () => {
  const personal = NLPHelper.extractLabeledFields(
    '微信：18463028036 | liwenqiang10_10@163.com',
  );
  assert.equal(personal.wechat, undefined);
});

test('微信字段保留微信号本体并移除手机号和邮箱', () => {
  const personal = NLPHelper.extractLabeledFields(
    '微信号：offer_console 18463028036 | liwenqiang10_10@163.com',
  );
  assert.equal(personal.wechat, 'offer_console');
});

test('政治面貌不会被当成姓名', () => {
  const personal = NLPHelper.parseResumeText(RESUME).personal!;
  assert.notEqual(personal.name, '中共党员');
});

test('简历未写性别时不推断', () => {
  const personal = NLPHelper.parseResumeText(RESUME).personal!;
  assert.ok(!personal.gender, `不应推断性别，实际得到 ${personal.gender}`);
});

test('自我评价按章节提取', () => {
  const personal = NLPHelper.parseResumeText(RESUME).personal!;
  assert.match(personal.selfEvaluation || '', /性格开朗乐观/);
});

test('学校行拆分为学校/专业/学历/起止时间', () => {
  const education = NLPHelper.parseResumeText(RESUME).education!;
  assert.equal(education.length, 2);
  assert.deepEqual(
    { ...education[0], id: undefined },
    {
      id: undefined,
      school: '北京师范大学',
      major: '理论经济学',
      degree: '硕士研究生',
      academicDegree: '硕士',
      startDate: '2024-09',
      endDate: '2027-06',
    }
  );
  assert.equal(education[1].school, '中国人民大学');
  assert.equal(education[1].degree, '本科');
  assert.equal(education[1].academicDegree, '学士');
});

test('教育经历不收录含「大学」的校园活动描述', () => {
  const education = NLPHelper.parseResumeText(RESUME).education!;
  const schools = education.map(e => e.school);
  assert.ok(
    !schools.some(s => s?.includes('创业训练计划')),
    `校园活动被误判为学校：${JSON.stringify(schools)}`
  );
});

test('识别不含「公司/集团」的机构名', () => {
  const experience = NLPHelper.parseResumeText(RESUME).experience!;
  assert.equal(experience.length, 3);
  assert.equal(experience[0].company, '科大讯飞');
  assert.equal(experience[0].position, 'AI产品经理');
  assert.equal(experience[1].company, '美团快驴');
  assert.equal(experience[1].position, '数据运营');
});

test('紧凑的公司别名和职位头部行可正确拆分', () => {
  const experience = NLPHelper.parseExperienceSection([
    '北京嘀嘀无限科技发展有限公司（滴滴）-实习生 2025.06-2025.09',
    '搭建企业内部 AI 知识库平台。',
    '北京快手科技有限公司（快手）-算法实习生 2024.06-2024.09',
    '参与推荐算法工程化建设。',
  ]);
  assert.equal(experience.length, 2);
  assert.equal(experience[0]?.company, '北京嘀嘀无限科技发展有限公司（滴滴）');
  assert.equal(experience[0]?.position, '实习生');
  assert.match(experience[0]?.description || '', /AI 知识库/);
  assert.equal(experience[1]?.company, '北京快手科技有限公司（快手）');
  assert.equal(experience[1]?.position, '算法实习生');
});

test('机构名含「研究」时不与职位对调', () => {
  const experience = NLPHelper.parseResumeText(RESUME).experience!;
  assert.equal(experience[2].company, '国务院发展研究中心大数据研究院');
  assert.equal(experience[2].position, '产品经理');
});

test('公司 · 团队｜岗位格式保留岗位内的空格和方向，团队跟着对应的经历', () => {
  const jobs = NLPHelper.parseExperienceSection([
    '示例甲 · 研发中心｜AI 平台开发实习生（计算方向） 2025.03 - 2025.09',
    '参与开发。',
    '示例乙 · 云服务｜研发工程师 2025.09 - 至今',
    '维护平台。',
  ]);
  assert.deepEqual(jobs.map(job => [job.company, job.position, job.description, job.endDate]), [
    ['示例甲', 'AI 平台开发实习生（计算方向）', '研发中心｜参与开发。', '2025-09'],
    ['示例乙', '研发工程师', '云服务｜维护平台。', '至今'],
  ]);
});

test('经历起止时间归一化为 YYYY-MM', () => {
  const experience = NLPHelper.parseResumeText(RESUME).experience!;
  assert.equal(experience[1].startDate, '2025-10');
  assert.equal(experience[1].endDate, '2026-01');
});

test('描述归入所属经历且不串段', () => {
  const experience = NLPHelper.parseResumeText(RESUME).experience!;
  assert.match(experience[0].description || '', /多模态医疗Agent/);
  assert.ok(
    !experience[0].description?.includes('美团'),
    '下一条经历的内容串入了上一条'
  );
  assert.match(experience[1].description || '', /编写SQL/);
});

test('技能只保留技能名，不含句子片段', () => {
  const skills = NLPHelper.parseResumeText(RESUME).skills!;
  for (const expected of ['SQL', 'Python', 'Stata', 'SPSS', 'Excel', 'Word']) {
    assert.ok(skills.includes(expected), `缺少技能 ${expected}`);
  }
  for (const skill of skills) {
    assert.ok(skill.length <= 16, `技能项过长：${skill}`);
    assert.ok(!/[。；]/.test(skill), `技能项含句子标点：${skill}`);
  }
});

test('「至今」结束时间', () => {
  const range = NLPHelper.extractDateRange('某公司 产品经理 2025/03 - 至今');
  assert.equal(range.startDate, '2025-03');
  assert.equal(range.endDate, '至今');
});

test('无章节标题的简历回退到全文扫描', () => {
  const plain = [
    '李华 lihua@example.com 13900001111',
    '清华大学 计算机科学与技术专业 · 本科 2019/09 - 2023/06',
    '腾讯科技有限公司 后端工程师 2023/07 - 至今',
  ].join('\n');

  const parsed = NLPHelper.parseResumeText(plain);
  assert.equal(parsed.education?.[0].school, '清华大学');
  assert.equal(parsed.education?.[0].degree, '本科');
  assert.equal(parsed.experience?.[0].company, '腾讯科技有限公司');
  assert.equal(parsed.experience?.[0].position, '后端工程师');
  assert.equal(parsed.experience?.[0].endDate, '至今');
});

test('年月直接连至今，不能吞掉“至”或猜测结束月份', () => {
  for (const date of ['2026年3月至今', '2026-03至今', '2026.03 — 至今']) {
    const parsed = NLPHelper.extractDateRange('甲公司 ' + date);
    assert.deepEqual(parsed, { startDate: '2026-03', endDate: '至今', rest: '甲公司' });
  }
});

test('JSON 导入保留 ISO 年月、明确的至今和独立起止字段', async () => {
  const { parseResumeJSON } = await import('../parsers/jsonParser.ts');
  const parsed = parseResumeJSON(JSON.stringify({ basic: { name: '张明' },
    experience: [{ company: '甲', date: '2025-09 - 2026-02' }, { company: '乙', date: '2026-03至今' }],
    projects: [{ name: '项目甲', startDate: '2024-11', endDate: '2025-02' }, { name: '项目乙', date: '2025-04' }],
  }));
  assert.deepEqual([...parsed.experience!, ...parsed.projects!].map(item => [item.startDate, item.endDate]),
    [['2025-09', '2026-02'], ['2026-03', '至今'], ['2024-11', '2025-02'], ['2025-04', '']]);
});

test('JSON 导入姓名拼音、链接和自我描述，保留每段教育与实习各自的地点', async () => {
  const { parseResumeJSON } = await import('../parsers/jsonParser.ts');
  const parsed = parseResumeJSON(JSON.stringify({
    basic: {
      name: '张明', location: '现居城市',
      customFields: [
        { label: '姓全拼（拼音/英文）', value: 'Zhang' },
        { label: '名全拼', value: 'Ming' },
        { label: '花名/昵称', value: '小明' },
        { label: '个人主页（B站/微博/GitHub）', value: 'https://example.org/me' },
        { label: '作品链接', value: 'https://example.org/works' },
        { label: '自我描述', value: '<p>喜欢开发工具</p>' },
      ],
    },
    personal: { hometown: '籍贯城市' },
    education: [
      { school: '甲大学', educationType: '非全日制', schoolAddress: '甲地' },
      { school: '乙大学', studyType: '全日制', schoolAddress: '乙地' },
    ],
    experience: [
      { company: '甲公司', workLocation: '丙地', industry: '软件', details: '编写脚本' },
      { company: '乙公司', workLocation: '丁地', industry: '零售', description: '整理数据' },
    ],
  }));
  const p = parsed.personal!;
  assert.deepEqual([p.name, p.lastNamePinyin, p.firstNamePinyin, p.nickname], ['张明', 'Zhang', 'Ming', '小明']);
  assert.deepEqual([p.homepage, p.portfolioUrl], ['https://example.org/me', 'https://example.org/works']);
  assert.deepEqual([p.hometown, p.currentAddress, p.selfEvaluation], ['籍贯城市', '现居城市', '喜欢开发工具']);
  assert.deepEqual(parsed.education?.map(e => [e.schoolAddress, e.educationType]), [['甲地', '非全日制'], ['乙地', '全日制']]);
  assert.deepEqual(parsed.experience?.map(e => [e.workLocation, e.industry, e.description]),
    [['丙地', '软件', '编写脚本'], ['丁地', '零售', '整理数据']]);
});

test('JSON 兼容 personal 字段，不拿到岗时间、求职方向或现居地填其他问题', async () => {
  const { parseResumeJSON } = await import('../parsers/jsonParser.ts');
  const personal = { name: '陈平', lastNamePinyin: 'Chen', firstNamePinyin: 'Ping', nickname: '小平',
    homepage: 'https://example.org/p', portfolioUrl: 'https://example.org/q' };
  const parsed = parseResumeJSON(JSON.stringify({
    personal, basic: { location: '现居城市', customFields: [
      { label: '到岗及实习时间', value: '随时到岗' }, { label: '求职方向', value: '后端' },
      { label: '紧急联系人昵称', value: '小东' }, { label: '父亲籍贯', value: '其他城市' },
    ] },
    education: [{ school: '甲校' }], experience: [{ company: '甲单位' }],
  }));
  for (const [key, value] of Object.entries(personal)) assert.equal(parsed.personal?.[key], value);
  assert.deepEqual([parsed.personal?.jobDirection, parsed.personal?.availability], ['后端', '随时到岗']);
  assert.ok(!parsed.personal?.selfEvaluation && !parsed.personal?.hometown);
  assert.ok(!parsed.education?.[0].schoolAddress && !parsed.experience?.[0].workLocation);
  const legacy = parseResumeJSON(JSON.stringify({ basic: { customFields: [{ label: '籍贯', value: '甲地' }] } }));
  assert.equal(legacy.personal?.hometown, '甲地');
});

test('JSON 自定义字段保留本人标签，不移除括号中的其他人身份', async () => {
  const { parseResumeJSON } = await import('../parsers/jsonParser.ts');
  const others = ['籍贯（父亲）', '个人主页（推荐人）', '微信（紧急联系人）', '监护人微信号',
    '性别(母亲)', '父亲民族', '姓全拼（拼音/英文）（推荐人）', '名全拼（百度云/微盘）'];
  const parsed = parseResumeJSON(JSON.stringify({
    personal: { wechat: 'my_id' },
    basic: { customFields: others.map(label => ({ label, value: '其他人' })) },
  }));
  assert.equal(parsed.personal?.wechat, 'my_id');
  assert.ok(!Object.values(parsed.personal!).includes('其他人'));
  const valid = parseResumeJSON(JSON.stringify({ basic: { customFields: [
    { label: '微信号', value: 'my_id' }, { label: '性别', value: '女' }, { label: '民族', value: '汉族' },
    { label: '名全拼 (拼音 / 英文)', value: 'Ming' }, { label: '作品链接（百度云/微盘）', value: 'https://example.org/work' },
  ] } })).personal!;
  assert.deepEqual([valid.wechat, valid.gender, valid.ethnicity, valid.firstNamePinyin, valid.portfolioUrl],
    ['my_id', '女', '汉族', 'Ming', 'https://example.org/work']);
});

test('简历页眉独立识别 GitHub、方向和到岗时间，工作正文不替代本人资料', () => {
  const parsed = NLPHelper.parseResumeText([
    '个人信息', 'GitHub 账号：demo-user', '求职方向：后端开发', '随时到岗 | 可实习4个月，每周到岗3天 |',
    '项目经历', 'GitHub: other-user', '求职方向：旧方向', '立即到岗',
  ].join('\n')).personal!;
  assert.equal(parsed.homepage, 'https://github.com/demo-user');
  assert.equal(parsed.jobDirection, '后端开发');
  assert.equal(parsed.availability, '随时到岗，可实习4个月，每周到岗3天');
  assert.ok(!parsed.selfEvaluation);
  const other = NLPHelper.parseResumeText('个人信息\n推荐人 GitHub: user\nGitHub: https://github.com/org/repo\n项目经历\n随时到岗').personal!;
  assert.ok(!other.homepage && !other.availability);
  for (const heading of ['紧急联系人', '开源项目', '推荐人信息', '团队成员']) {
    assert.ok(!NLPHelper.parseResumeText('个人信息\n示例\n' + heading + '\nGitHub: other-user').personal?.homepage);
  }
});

test('文本简历保留 GitHub 账号尾部字符，不能把无效账号裁成他人的主页', () => {
  const homepage = (value: string) => NLPHelper.parseResumeText(
    '个人信息\n • GitHub 账号：' + value + '  \r\n教育背景\n示例大学',
  ).personal?.homepage;
  assert.equal(homepage('demo-dev'), 'https://github.com/demo-dev');
  for (const value of ['demo-dev_', 'demo-dev=', 'demo-dev -', 'https://github.com/demo-dev-', 'demo-dev/repo']) {
    assert.equal(homepage(value), undefined, value);
  }
});

test('JSON 明示 GitHub 账号时补齐个人主页，保留明确的主页和独立求职信息', async () => {
  const { parseResumeJSON } = await import('../parsers/jsonParser.ts');
  const url = 'https://github.com/Sample-Dev42';
  for (const data of [
    { basic: { github: 'Sample-Dev42' } }, { personal: { github: url + '/' } },
    { basic: { customFields: [{ label: 'GitHub 账号', value: '@Sample-Dev42' }] } },
    { basic: { customFields: [{ label: 'GitHub', value: url }] } },
  ]) assert.equal(parseResumeJSON(JSON.stringify(data)).personal?.homepage, url);
  const profile = parseResumeJSON(JSON.stringify({
    basic: { jobDirection: '软件开发', customFields: [
      { label: 'GitHub', value: 'Sample-Dev42' }, { label: '个人主页', value: 'https://example.org/me' },
    ] },
    personal: { availability: '每周 4 天' },
  })).personal!;
  assert.deepEqual([profile.homepage, profile.jobDirection, profile.availability, profile.selfEvaluation],
    ['https://example.org/me', '软件开发', '每周 4 天', '']);
});

test('JSON 忽略第三方、冲突、非 GitHub 账号及非个人主页的链接', async () => {
  const { parseResumeJSON } = await import('../parsers/jsonParser.ts');
  for (const github of ['none', 'https://github.com/about', 'https://github.com/example/repo', 'https://github.com/orgs/example',
    'https://github.com.example.org/name', 'https://github.com@evil.example.org/name', 'https://example.org/me',
    'https://github.com/login', 'https://github.com/me?x=1', 'https://github.com/a/../b', 'a--b', '-x', 'a'.repeat(40)]) {
    assert.ok(!parseResumeJSON(JSON.stringify({ basic: { github } })).personal?.homepage, github);
  }
  const customFields = ['推荐人 GitHub', 'GitHub（团队）', 'GitHub 项目', '个人博客', '求职方向（推荐人）']
    .map(label => ({ label, value: 'Sample-Dev42' }));
  const profile = parseResumeJSON(JSON.stringify({ basic: { customFields } })).personal!;
  assert.ok(!profile.homepage && !profile.jobDirection);
  assert.ok(!parseResumeJSON(JSON.stringify({ basic: { github: 'dev1' }, personal: { github: 'dev2' } })).personal?.homepage);
});
