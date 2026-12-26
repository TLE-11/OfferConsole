import assert from 'node:assert/strict';
import test from 'node:test';
import type { UserProfile } from './types.ts';
import { parseStoredResumeText, withMihoyoResumeDetails } from '../background/resumeSnapshot.ts';
import { createBackupDocument, parseAndValidateBackup, serializeBackup } from './backup.ts';
import {
  buildProfileForResume,
  createResumeProfileSnapshot,
  createResumeVariant,
  getResumeLibrary,
  LEGACY_RESUME_ID,
  normalizeResumeLibrary,
  removeResumeVariant,
  resolveResumeSelection,
  upsertResumeVariant,
} from './resumes.ts';

const legacyResume = {
  fileName: '产品经理-张三.pdf',
  fileData: 'data:application/pdf;base64,QQ==',
  fileType: 'pdf',
  uploadDate: '2026-09-07T00:00:00.000Z',
};

test('旧版单简历自动迁移为默认分类且保留原文件名', () => {
  const library = getResumeLibrary({ resume: legacyResume });
  assert.equal(library[0]?.id, LEGACY_RESUME_ID);
  assert.equal(library[0]?.category, '默认简历');
  assert.equal(library[0]?.fileName, '产品经理-张三.pdf');
});

test('显式空简历库不会重新恢复旧版简历', () => {
  const profile = { resume: legacyResume, resumes: [] };
  assert.deepEqual(getResumeLibrary(profile), []);
  assert.equal(resolveResumeSelection(profile, undefined), undefined);
});

test('同一文件重复添加时更新原条目而不是追加副本', () => {
  const oldResume = createResumeVariant(legacyResume, { id: 'old', category: '旧分类' });
  const newResume = createResumeVariant(legacyResume, { id: 'new', category: '新分类' });
  const result = upsertResumeVariant([oldResume], newResume);
  assert.equal(result.length, 1);
  assert.equal(result[0]?.id, 'old');
  assert.equal(result[0]?.category, '新分类');
});

test('删除最后一份简历会清空兼容字段且不会复活', () => {
  const resume = createResumeVariant(legacyResume, { id: 'only', category: '默认简历' });
  const profile = {
    personal: {}, education: [], experience: [], projects: [], customInformation: [], skills: [], certifications: [],
    resume: legacyResume,
    resumes: [resume],
  } as any;
  const removed = removeResumeVariant(profile, 'only');
  assert.deepEqual(removed.resumes, []);
  assert.equal(removed.resume, undefined);
  assert.deepEqual(getResumeLibrary(removed), []);
});

test('本次可明确选择不上传或指定简历', () => {
  const profile = {
    resume: legacyResume,
    resumes: [
      { ...legacyResume, id: 'pm', category: '产品岗' },
      { ...legacyResume, id: 'operation', category: '运营岗', fileName: '运营版.pdf' },
    ],
  };
  assert.equal(resolveResumeSelection(profile, null), undefined);
  assert.equal(resolveResumeSelection(profile, 'operation')?.fileName, '运营版.pdf');
  assert.equal(resolveResumeSelection(profile, 'missing'), undefined);
  assert.equal(resolveResumeSelection(profile, undefined)?.fileName, legacyResume.fileName);
  assert.equal(resolveResumeSelection(profile, undefined), profile.resumes[0]);
});

test('插件分类不会改写简历原文件名', () => {
  const variant = createResumeVariant(legacyResume, { id: 'pm', category: '  产品岗  ' });
  assert.equal(variant.category, '产品岗');
  assert.equal(variant.fileName, '产品经理-张三.pdf');
});

test('每份简历保留独立经历，但基础资料始终跟随设置页', () => {
  const productProfile = createResumeProfileSnapshot({
    rawText: '产品版',
    personal: { name: '张三', email: 'product@example.com' },
    education: [],
    experience: [{ company: '甲公司', position: '产品经理' }],
    projects: [],
    skills: ['原型设计'],
  });
  const operationProfile = createResumeProfileSnapshot({
    rawText: '运营版',
    personal: { name: '张三' },
    education: [],
    experience: [{ company: '乙公司', position: '内容运营' }],
    projects: [],
    skills: ['用户增长'],
  });
  const profile = {
    personal: { name: '默认姓名', email: 'base@example.com' },
    education: [], experience: [], projects: [], customInformation: [], skills: [], certifications: [],
    resumes: [
      createResumeVariant(legacyResume, { id: 'pm', category: '产品岗', parsedProfile: productProfile }),
      createResumeVariant({ ...legacyResume, fileName: '运营版.pdf' }, { id: 'ops', category: '运营岗', parsedProfile: operationProfile }),
    ],
  } as any;

  const product = buildProfileForResume(profile, 'pm');
  const operation = buildProfileForResume(profile, 'ops');
  assert.equal(product.experience[0]?.position, '产品经理');
  assert.equal(product.personal.name, '默认姓名');
  assert.equal(product.personal.email, 'base@example.com');
  assert.equal(operation.experience[0]?.position, '内容运营');
  assert.equal(operation.personal.email, 'base@example.com');
  assert.deepEqual(operation.skills, ['用户增长']);
});

test('设置页基础资料覆盖简历误识别值，自我评价仍随简历切换', () => {
  const parsedProfile = createResumeProfileSnapshot({
    rawText: '出生日期：2002.9 电话：17684515539',
    personal: {
      birthDate: '2002.9 电话：17684515539',
      phone: '17684515539',
      selfEvaluation: '面向产品岗位的自我评价',
    },
    education: [], experience: [], projects: [], skills: [],
  });
  const profile = {
    personal: {
      name: '张三',
      birthDate: '2002-09-16',
      phone: '13900001111',
      selfEvaluation: '默认评价',
    },
    education: [], experience: [], projects: [], customInformation: [], skills: [], certifications: [],
    resumes: [createResumeVariant(legacyResume, { id: 'pm', parsedProfile })],
  } as any;

  const selected = buildProfileForResume(profile, 'pm');
  assert.equal(selected.personal.birthDate, '2002-09-16');
  assert.equal(selected.personal.phone, '13900001111');
  assert.equal(selected.personal.selfEvaluation, '面向产品岗位的自我评价');
});

test('求职方向和到岗信息只取当前简历，切换、删除或无快照时不借用默认内容', () => {
  const old = createResumeVariant(legacyResume, {
    id: 'old', parsedProfile: createResumeProfileSnapshot({
      rawText: '', personal: { jobDirection: '设计', availability: '六月到岗' },
    }),
  });
  const next = createResumeVariant({ ...legacyResume, fileName: '新版.pdf' }, {
    id: 'new', parsedProfile: createResumeProfileSnapshot({
      rawText: '', personal: { jobDirection: '开发', availability: '   ' },
    }),
  });
  const unparsed = createResumeVariant({ ...legacyResume, fileName: '未解析.pdf' }, { id: 'unparsed' });
  const profile: UserProfile = {
    personal: { name: '张三', phone: '', email: '', birthDate: '', gender: '',
      jobDirection: '默认方向', availability: '旧到岗时间', selfEvaluation: '默认评价', homepage: 'https://example.org' },
    education: [], experience: [], projects: [], skills: [], certifications: [], customInformation: [],
    resume: old, resumes: [old, next, unparsed],
  };
  const before = structuredClone(profile);
  const read = (id: string | null | undefined, source = profile) => {
    const { jobDirection, availability } = buildProfileForResume(source, id).personal;
    return [jobDirection, availability];
  };
  assert.deepEqual(read(undefined), ['设计', '六月到岗']);
  assert.deepEqual(read('new'), ['开发', undefined]);
  for (const id of [null, 'missing', 'unparsed']) assert.deepEqual(read(id), [undefined, undefined]);
  const removed = removeResumeVariant(profile, 'old');
  assert.deepEqual(read(undefined, removed), ['开发', undefined]);
  assert.deepEqual(read('old', removed), [undefined, undefined]);
  const single = buildProfileForResume({ ...profile, resume: unparsed, resumes: [unparsed] }, 'unparsed');
  assert.equal(single.personal.jobDirection, undefined);
  assert.equal(single.personal.availability, undefined);
  assert.equal(single.personal.selfEvaluation, profile.personal.selfEvaluation);
  assert.equal(single.personal.homepage, profile.personal.homepage);
  assert.deepEqual(profile, before);
});

test('米哈游旧快照从所选文件临时补充主页、求职方向和到岗时间，不改原资料和其他字段', () => {
  const old = createResumeVariant({ ...legacyResume, parsedText: '求职方向：其他方向' }, {
    id: 'old', parsedProfile: createResumeProfileSnapshot({
      rawText: '', personal: { homepage: 'https://old.example.org' },
    }),
  });
  const selected = createResumeVariant({
    ...legacyResume, fileName: '新版.pdf', parsedText: [
      '个人信息', '示例人', 'GitHub: sample-dev', '求职方向：软件开发', '随时到岗', '电话：13800000000',
    ].join('\n'),
  }, {
    id: 'selected', parsedProfile: createResumeProfileSnapshot({
      rawText: '', personal: { selfEvaluation: '用户评价', jobDirection: '   ' },
      experience: [{ company: '示例公司' }],
    }),
  });
  const profile: UserProfile = {
    personal: { name: '', phone: '', email: '', birthDate: '', gender: '', homepage: 'https://old.example.org' },
    education: [], experience: [], projects: [], skills: [], certifications: [], customInformation: [],
    resume: old, resumes: [old, selected],
  };
  const before = structuredClone(profile);
  const updated = withMihoyoResumeDetails(profile, 'selected');
  const snapshot = resolveResumeSelection(updated, 'selected')?.parsedProfile;
  assert.deepEqual(snapshot?.personal, {
    homepage: 'https://github.com/sample-dev', jobDirection: '软件开发', availability: '随时到岗', selfEvaluation: '用户评价',
  });
  assert.equal(snapshot?.experience, selected.parsedProfile?.experience);
  assert.equal(updated.resumes?.[0], old);
  assert.equal(updated.personal, profile.personal);
  assert.equal(buildProfileForResume(updated, 'selected').personal.homepage, 'https://github.com/sample-dev');
  assert.equal(withMihoyoResumeDetails(updated, 'selected'), updated);
  for (const id of [null, 'missing']) assert.equal(withMihoyoResumeDetails(profile, id), profile);
  assert.deepEqual(profile, before);
});

test('旧 JSON 首次迁移和米哈游补全都用结构化规则，保留明确主页和已有方向', () => {
  const parsedText = JSON.stringify({
    basic: { github: 'demo-dev', jobDirection: '文件内方向' }, personal: { availability: '每周4天' },
  });
  const migrated = createResumeProfileSnapshot(parseStoredResumeText('.JSON', parsedText));
  assert.equal(migrated.personal.homepage, 'https://github.com/demo-dev');
  assert.equal(migrated.personal.jobDirection, '文件内方向');
  assert.equal(migrated.personal.availability, '每周4天');
  const selected = createResumeVariant({ ...legacyResume, fileName: '示例.json', fileType: 'json', parsedText }, {
    id: 'json', parsedProfile: createResumeProfileSnapshot({ rawText: '', personal: { jobDirection: '已确认方向' } }),
  });
  const profile: UserProfile = {
    personal: { name: '', phone: '', email: '', birthDate: '', gender: '', homepage: 'https://manual.example.org' },
    education: [], experience: [], projects: [], skills: [], certifications: [], customInformation: [], resumes: [selected],
  };
  const current = buildProfileForResume(withMihoyoResumeDetails(profile), undefined).personal;
  assert.equal(current.homepage, profile.personal.homepage);
  assert.equal(current.jobDirection, '已确认方向');
  assert.equal(current.availability, '每周4天');
  for (const text of ['{', '', undefined]) {
    const invalid = { ...profile, resumes: [{ ...selected, parsedText: text }] };
    assert.equal(withMihoyoResumeDetails(invalid), invalid);
  }
});

test('简历没有解析出项目、经历或技能时使用个人信息页的数据', () => {
  const parsedProfile = createResumeProfileSnapshot({
    rawText: '未识别到结构化经历',
    personal: {},
    education: [],
    experience: [],
    projects: [],
    skills: [],
  });
  const profile = {
    personal: { name: '张三' },
    education: [],
    experience: [{ id: 'manual-exp', company: '手动填写公司', position: '实习生' }],
    projects: [{ id: 'manual-project', name: '个人信息页项目', role: '负责人' }],
    customInformation: [],
    skills: ['Python'],
    certifications: [],
    resumes: [createResumeVariant(legacyResume, { id: 'empty-parsed', parsedProfile })],
  } as any;

  const selected = buildProfileForResume(profile, 'empty-parsed');
  assert.equal(selected.experience[0]?.company, '手动填写公司');
  assert.equal(selected.projects[0]?.name, '个人信息页项目');
  assert.deepEqual(selected.skills, ['Python']);
});

test('所选简历漏解析经历时仍保留设置页中未匹配的经历', () => {
  const parsedProfile = createResumeProfileSnapshot({
    rawText: '仅解析出滴滴经历',
    personal: {}, education: [], projects: [], skills: [],
    experience: [{ company: '北京嘀嘀无限科技发展有限公司（滴滴）', position: '实习生' }],
  });
  const profile = {
    personal: { name: '李文强' }, education: [], projects: [], customInformation: [], skills: [], certifications: [],
    experience: [
      { id: 'didi', company: '北京嘀嘀无限科技发展有限公司（滴滴）', position: '实习生', startDate: '2025-06', endDate: '2025-09', description: '全局滴滴描述' },
      { id: 'kuaishou', company: '快手', position: '算法实习生', startDate: '2024-06', endDate: '2024-09', description: '快手描述' },
    ],
    resumes: [createResumeVariant(legacyResume, { id: 'target', parsedProfile })],
  } as any;

  const selected = buildProfileForResume(profile, 'target');
  assert.equal(selected.experience.length, 2);
  assert.equal(selected.experience[0]?.company, '北京嘀嘀无限科技发展有限公司（滴滴）');
  assert.equal(selected.experience[0]?.description, '全局滴滴描述');
  assert.equal(selected.experience[1]?.company, '快手');
});

test('简历包含有效项目时仍使用当前简历的独立项目', () => {
  const parsedProfile = createResumeProfileSnapshot({
    rawText: '项目经历',
    personal: {}, education: [], experience: [], skills: [],
    projects: [{ name: '简历定制项目', role: '负责人' }],
  });
  const profile = {
    personal: { name: '张三' }, education: [], experience: [], customInformation: [], skills: [], certifications: [],
    projects: [{ id: 'manual-project', name: '个人信息页项目', role: '成员' }],
    resumes: [createResumeVariant(legacyResume, { id: 'project-resume', parsedProfile })],
  } as any;

  const selected = buildProfileForResume(profile, 'project-resume');
  assert.equal(selected.projects.length, 1);
  assert.equal(selected.projects[0]?.name, '简历定制项目');
});

test('旧快照中被截断成零月的入学日期不能作为出生年份', () => {
  const resume = createResumeVariant(legacyResume, {
    id: 'old',
    parsedProfile: { personal: { birthDate: '2025-00' }, education: [], experience: [], projects: [], skills: [] },
  });
  assert.equal(normalizeResumeLibrary({ resumes: [resume] })[0].parsedProfile?.personal.birthDate, '');
});

test('旧简历快照中的出生日期脏数据会在加载时自动清理', () => {
  const resumes = normalizeResumeLibrary({
    resumes: [{
      ...legacyResume,
      id: 'old-date',
      category: '默认简历',
      parsedProfile: {
        personal: { birthDate: '2002.9 电话：17684515539' },
        education: [], experience: [], projects: [], skills: [],
      },
    }],
  });
  assert.equal(resumes[0]?.parsedProfile?.personal.birthDate, '2002-09');
});

test('旧简历没有独立资料时继续使用全局资料', () => {
  const profile = {
    personal: { name: '旧版用户' },
    education: [], experience: [], projects: [], customInformation: [], skills: [], certifications: [],
    resume: legacyResume,
  } as any;
  assert.equal(buildProfileForResume(profile, LEGACY_RESUME_ID).personal.name, '旧版用户');
});

test('旧简历的硕士字段迁移为独立的学历层次和学位', () => {
  const resumes = normalizeResumeLibrary({
    resumes: [{
      ...legacyResume,
      id: 'old-master',
      category: '默认简历',
      parsedProfile: {
        personal: {},
        education: [{ id: 'edu-1', school: '新疆大学', major: '能源动力', degree: '硕士', startDate: '', endDate: '' }],
        experience: [],
        projects: [],
        skills: [],
      },
    }],
  });
  assert.equal(resumes[0]?.parsedProfile?.education[0]?.degree, '硕士研究生');
  assert.equal(resumes[0]?.parsedProfile?.education[0]?.academicDegree, '硕士');
});

test('简历解析缺少学院时按学校和学历层次使用手动资料补全', () => {
  const profile = {
    personal: { name: '张三' },
    education: [
      { id: 'base-undergraduate', school: '山东科技大学', college: '智能装备学院', major: '过程装备与控制工程', majorCategory: '机械类', degree: '本科', academicDegree: '工学学士', startDate: '', endDate: '' },
      { id: 'base-master', school: '新疆大学', college: '电气工程学院', major: '能源动力', majorCategory: '动力工程及工程热物理', degree: '硕士研究生', academicDegree: '工程硕士', startDate: '', endDate: '' },
    ],
    experience: [], projects: [], customInformation: [], skills: [], certifications: [],
    resumes: [{
      ...legacyResume,
      id: 'target',
      category: '目标岗位',
      parsedProfile: {
        personal: {},
        education: [
          { id: 'resume-master', school: '新疆大学', college: '', major: '能源动力', degree: '硕士研究生', startDate: '', endDate: '' },
          { id: 'resume-undergraduate', school: '山东科技大学', college: '', major: '过程装备与控制工程', degree: '本科', startDate: '', endDate: '' },
        ],
        experience: [], projects: [], skills: [],
      },
    }],
  } as any;
  const selected = buildProfileForResume(profile, 'target');
  assert.equal(selected.education[0]?.college, '电气工程学院');
  assert.equal(selected.education[0]?.majorCategory, '动力工程及工程热物理');
  assert.equal(selected.education[1]?.college, '智能装备学院');
  assert.equal(selected.education[1]?.academicDegree, '工学学士');
});

test('切换简历时不能跨学校、跨学历或按序号补入另一段经历的资料', () => {
  const parsedProfile = createResumeProfileSnapshot({
    rawText: '',
    personal: {},
    education: [
      { school: '甲大学', degree: '硕士研究生' },
      { school: '乙大学', degree: '本科' },
      { school: '丙大学', degree: '博士研究生' },
    ],
    experience: [], projects: [], skills: [],
  });
  const profile = {
    personal: {}, experience: [], projects: [], skills: [], certifications: [], customInformation: [],
    education: [
      { school: '甲大学', degree: '本科', college: '甲学院', educationType: '自考' },
      { school: '丁大学', degree: '本科', college: '丁学院', educationType: '自考' },
      { school: '戊大学', degree: '硕士研究生', college: '戊学院', educationType: '自考' },
    ],
    resumes: [createResumeVariant(legacyResume, { id: 'chosen', parsedProfile })],
  } as any;
  const selected = buildProfileForResume(profile, 'chosen');
  assert.equal(selected.education.length, 3);
  assert.ok(selected.education.every(item => !item.college && !item.educationType));
});

test('同校同学历的专业、入学月或毕业月冲突时，不沿用旧记录的日期、学习形式和校区', () => {
  const base = { school: '甲大学', degree: '本科', major: '计算机', startDate: '2020-09', endDate: '2024-06' };
  const old = createResumeProfileSnapshot({
    rawText: '', education: [{ ...base, schoolAddress: '甲市', educationType: '全日制' }],
  });
  for (const row of [
    { ...base, major: '金融', endDate: '' },
    { ...base, startDate: '2021-09', endDate: '' },
    { ...base, endDate: '2025-06', startDate: '' },
  ]) {
    const current = createResumeProfileSnapshot({ rawText: '', education: [row] });
    const profile = {
      ...old, customInformation: [], certifications: [],
      resumes: [
        createResumeVariant(legacyResume, { id: 'old', parsedProfile: old }),
        createResumeVariant({ ...legacyResume, fileName: '新版.pdf' }, { id: 'new', parsedProfile: current }),
      ],
    } as any;
    for (const resumes of [profile.resumes, profile.resumes.slice(1)]) {
      assert.deepEqual(buildProfileForResume({ ...profile, resumes }, 'new').education, current.education);
    }
  }
});

test('同一教育经历日期格式不同仍可补录，一个旧记录对应多条新记录则保持空白', () => {
  const school = { school: '甲大学', degree: '本科', major: '通信工程' };
  const row = { ...school, startDate: '2020年9月', endDate: '2024.06' };
  function choose(education: typeof row[]) {
    const parsedProfile = createResumeProfileSnapshot({ rawText: '', education });
    const profile = {
      ...parsedProfile, customInformation: [], certifications: [],
      education: [{ ...school, startDate: '2020-09', endDate: '2024-06', educationType: '全日制', schoolAddress: '甲市' }],
      resumes: [createResumeVariant(legacyResume, { id: 'new', parsedProfile })],
    } as any;
    return buildProfileForResume(profile, 'new').education;
  }
  const [selected] = choose([row]);
  assert.equal(selected.educationType, '全日制');
  assert.equal(selected.schoolAddress, '甲市');
  assert.ok(choose([row, { ...row, major: '' }]).every(s => !s.educationType && !s.schoolAddress));
});

test('切换简历和删除旧版后，只保留当前简历的实习顺序、日期和项目', () => {
  const old = createResumeProfileSnapshot({
    rawText: '', personal: {}, education: [], skills: ['旧技能'],
    experience: [
      { company: '甲公司（甲）', position: '实习生', startDate: '2026-03', endDate: '至今' },
      { company: '乙公司', position: '实习生', startDate: '2025-05', endDate: '2025-08' },
    ],
    projects: [{ name: '旧项目' }],
  });
  const current = createResumeProfileSnapshot({
    rawText: '', personal: {}, education: [], skills: [], projects: [],
    experience: [
      { company: '甲', position: '平台研发', startDate: '2026-03', endDate: '2026-09' },
      { company: '丙公司', position: '研发', startDate: '2026-09', endDate: '至今' },
    ],
  });
  const first = createResumeVariant(legacyResume, { id: 'old', parsedProfile: old });
  const next = createResumeVariant({ ...legacyResume, fileData: 'Qg==' }, { id: 'new', parsedProfile: current });
  const profile = {
    ...old, personal: { name: '张三' }, customInformation: [], certifications: [],
    resume: first, resumes: [first, next],
  } as any;
  const before = structuredClone(profile);
  for (const source of [profile, removeResumeVariant(profile, 'old')]) {
    const selected = buildProfileForResume(source, 'new');
    assert.deepEqual(selected.experience, current.experience);
    assert.deepEqual(selected.projects, []);
    assert.deepEqual(selected.skills, []);
    assert.equal(selected.resume, next);
  }
  assert.deepEqual(buildProfileForResume(profile, 'old').experience, old.experience);
  assert.deepEqual(buildProfileForResume(profile, null).experience, old.experience);
  assert.deepEqual(profile, before);
});

test('多版本中空白快照不继承默认学校、经历、项目、技能和评价', () => {
  const old = createResumeProfileSnapshot({
    rawText: '', personal: { selfEvaluation: '旧评价' }, education: [{ school: '旧大学' }], skills: ['旧技能'],
    experience: [{ company: '甲公司', position: '实习生' }], projects: [{ name: '旧项目' }],
  });
  const current = createResumeProfileSnapshot({ rawText: '', personal: {}, education: [], skills: [], projects: [], experience: [] });
  const profile = {
    ...old, personal: { ...old.personal, name: '默认姓名' }, customInformation: [], certifications: [],
    resumes: [
      createResumeVariant(legacyResume, { id: 'old', parsedProfile: old }),
      createResumeVariant({ ...legacyResume, fileName: '新版.pdf' }, { id: 'new', parsedProfile: current }),
    ],
  } as any;
  profile.resumes.push(createResumeVariant({ ...legacyResume, fileName: '未解析.pdf' }, { id: 'unparsed' }));
  for (const id of ['new', 'unparsed', 'deleted']) {
    const selected = buildProfileForResume(profile, id);
    assert.deepEqual(selected.education, []);
    assert.deepEqual(selected.experience, []);
    assert.deepEqual(selected.projects, []);
    assert.deepEqual(selected.skills, []);
    assert.equal(selected.personal.name, '默认姓名');
    assert.ok(!selected.personal.selfEvaluation);
    assert.equal(selected.resume?.fileName, profile.resumes.find((r: { id: string }) => r.id === id)?.fileName);
  }
});

test('同公司同职位只补唯一且日期相容的记录，不能串入不同任期的内容', () => {
  const job = { company: '甲公司', position: '实习生' };
  const parsedProfile = createResumeProfileSnapshot({
    rawText: '', personal: {}, education: [], skills: [], projects: [],
    experience: [
      { ...job, startDate: '2026-03', endDate: '2026-09' },
      { ...job, startDate: '2025-03', endDate: '2025-06' },
      { company: '乙公司', position: '开发', startDate: '2026-02' },
      { position: '销售' },
    ],
  });
  const profile = {
    personal: {}, education: [], projects: [], skills: [], customInformation: [], certifications: [],
    experience: [
      { ...job, id: 'old', startDate: '2026-03', endDate: '至今', description: '旧描述' },
      { ...job, id: 'manual', startDate: '2025.03', endDate: '2025.06', description: '手动补充' },
      { id: 'a', company: '乙公司', position: '开发', startDate: '2026-02', description: '选项甲' },
      { id: 'b', company: '乙公司', position: '开发', startDate: '2026-02', description: '选项乙' },
      { id: 'role', position: '销售', description: '缺少公司' },
    ],
    resumes: [createResumeVariant(legacyResume, { id: 'new', parsedProfile })],
  } as any;
  const selected = buildProfileForResume(profile, 'new');
  assert.deepEqual(selected.experience.map(row => row.description), ['', '手动补充', '', '']);
});

test('同一实习的旧快照值不回填新版空项，设置页后补的内容仍可用', () => {
  const job = { company: '甲公司', position: '实习生', startDate: '2026-03' };
  const old = createResumeProfileSnapshot({
    rawText: '', experience: [{ ...job, endDate: '至今', description: '旧版描述' }],
  });
  const current = createResumeProfileSnapshot({ rawText: '', experience: [job] });
  const profile = {
    ...old, personal: {}, customInformation: [], certifications: [],
    experience: [{ ...old.experience[0], achievements: '手动补充' }],
    resumes: [
      createResumeVariant(legacyResume, { id: 'old', parsedProfile: old }),
      createResumeVariant({ ...legacyResume, fileName: '新版.pdf' }, { id: 'new', parsedProfile: current }),
    ],
  } as any;
  const [selected] = buildProfileForResume(profile, 'new').experience;
  assert.equal(selected.endDate, '');
  assert.equal(selected.description, '');
  assert.equal(selected.achievements, '手动补充');
});

test('当前版本的校区、行业、工作地点及链接分开保留，空值不继承其他快照', () => {
  const job = { company: '甲公司', position: '开发', startDate: '2026-01' };
  const education = { school: '甲大学', degree: '本科' };
  const old = createResumeProfileSnapshot({
    rawText: '', personal: { homepage: 'https://old.example.org', portfolioUrl: 'https://old.example.org/work' },
    education: [{ ...education, schoolAddress: '甲市' }],
    experience: [{ ...job, industry: '制造业', workLocation: '甲市' }],
  });
  const next = createResumeProfileSnapshot({
    rawText: '', personal: { portfolioUrl: 'https://new.example.org/work' },
    education: [education], experience: [{ ...job, industry: '互联网' }],
  });
  const profile = {
    ...old, customInformation: [], certifications: [],
    resumes: [
      createResumeVariant(legacyResume, { id: 'old', parsedProfile: old }),
      createResumeVariant({ ...legacyResume, fileName: '新版.pdf' }, { id: 'new', parsedProfile: next }),
    ],
  } as any;
  for (const source of [profile, removeResumeVariant(profile, 'old')]) {
    const selected = buildProfileForResume(source, 'new');
    assert.equal(selected.experience[0].industry, '互联网');
    assert.ok(!selected.experience[0].workLocation);
    assert.ok(!selected.education[0].schoolAddress);
    assert.equal(selected.personal.portfolioUrl, 'https://new.example.org/work');
    assert.ok(!selected.personal.homepage);
  }
});

test('删除默认简历并恢复备份后，残缺或未解析的新版不继承旧资料', () => {
  const job = { company: '甲公司', position: '研发' };
  const old = createResumeProfileSnapshot({
    rawText: '', personal: { selfEvaluation: '旧评价' }, projects: [{ name: '旧项目' }], skills: ['旧技能'],
    experience: [{ ...job, startDate: '2026-04', endDate: '至今', description: '旧描述' }, { company: '旧乙' }],
  });
  const first = createResumeVariant(legacyResume, { id: 'old', parsedProfile: old });
  for (const experience of [[{ ...job, startDate: '2026-04' }], [job], [], undefined]) {
    const parsedProfile = experience && createResumeProfileSnapshot({ rawText: '', experience });
    const next = createResumeVariant({ ...legacyResume, fileData: 'Qg==' }, { id: 'new', parsedProfile });
    const profile = { ...old, customInformation: [], certifications: [], resume: first, resumes: [first, next] } as any;
    const removed = removeResumeVariant(profile, 'old');
    const result = parseAndValidateBackup(serializeBackup(createBackupDocument({
      userProfile: removed, llmConfig: null, settings: null,
    }, '0.1.7')));
    assert.ok(result.success && result.document.data.userProfile);
    const restored = result.document.data.userProfile;
    assert.deepEqual(restored.experience, old.experience);
    const selected = buildProfileForResume(restored, 'new');
    assert.deepEqual(selected.experience, parsedProfile?.experience ?? []);
    assert.deepEqual(selected.projects, []);
    assert.deepEqual(selected.skills, []);
    assert.equal(selected.personal.selfEvaluation, '');
  }
});
