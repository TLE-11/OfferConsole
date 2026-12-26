import assert from 'node:assert/strict';
import test from 'node:test';
import { FieldType } from '../shared/types.ts';
import { FieldMatcher } from './fieldMatcher.ts';

function match(name: string, context = ''): FieldType {
  return FieldMatcher.matchFieldType(name, '', '', '', 'text', '', context).fieldType;
}

test('简历命名空间中的文本框不会命中附件，真正的文件控件仍可识别', () => {
  for (const id of ['resumeInfo_nicknameList', 'resumeInfo_selfWebList', 'resumeInfo_workUrlList',
    'resumeInfo_firstName', 'resumeInfo_lastName', 'resumeInfo_birthPlace', 'resumeInfo_misc', 'attachment_name']) {
    assert.equal(FieldMatcher.matchFieldType('', id, '', '', 'text', '').fieldType, FieldType.UNKNOWN, id);
    assert.equal(match(id), FieldType.UNKNOWN, id);
  }
  assert.equal(match('resumeInfo_email'), FieldType.EMAIL);
  assert.equal(FieldMatcher.matchFieldType('', 'resumeInfo_file', '', '简历附件', 'file', '').fieldType, FieldType.RESUME_FILE);
});

test('字段匹配使用词边界，避免通用 id/job/contact 子串误判', () => {
  assert.equal(match('contactEmail'), FieldType.EMAIL);
  assert.equal(match('candidate_id'), FieldType.UNKNOWN);
  assert.equal(match('job_location'), FieldType.UNKNOWN);
  assert.equal(match('valid_from'), FieldType.UNKNOWN);
});

test('紧急联系人字段不会套用候选人本人的姓名或电话', () => {
  const emergencyPhone = FieldMatcher.matchFieldType(
    'emergency_phone', '', '', '紧急联系电话', 'tel', '', '紧急联系人信息',
  );
  const emergencyName = FieldMatcher.matchFieldType(
    'contact_name', '', '', '紧急联系人姓名', 'text', 'name', '紧急联系人信息',
  );
  assert.equal(emergencyPhone.fieldType, FieldType.UNKNOWN);
  assert.equal(emergencyName.fieldType, FieldType.UNKNOWN);
});

test('第三方只在控件名、亲属称谓或分组标题中标明时也不能使用本人资料', () => {
  for (const name of ['emergency_phone', 'emergencyPhone', 'emergencyphone', 'emergency[0].mobile', 'fatherPhone']) {
    assert.equal(FieldMatcher.matchFieldType(name, '', '', '电话', 'tel', '').fieldType, FieldType.UNKNOWN, name);
  }
  for (const name of ['emergencyName', '父亲手机号', '家庭成员姓名', '紧急电话']) {
    assert.equal(match(name), FieldType.UNKNOWN, name);
  }
  assert.equal(match('phone', '紧急联系人'), FieldType.UNKNOWN);
  assert.equal(match('family_name'), FieldType.NAME);
});

test('含多道题的 fieldset 仅共用标题，本人的联系方式不受紧急联系人题干影响', () => {
  const fieldset = {
    textContent: '个人信息 姓名 手机号 紧急联系人电话',
    getAttribute: () => null,
    querySelector: () => ({ textContent: '个人信息' }),
    querySelectorAll: () => [1, 2, 3],
  };
  const input = {
    closest: (selector: string) => selector.includes('fieldset') ? fieldset : null,
    getRootNode: () => ({}),
    getAttribute: (key: string) => key === 'aria-label' ? '手机号' : null,
  } as unknown as HTMLInputElement;
  const { labelText, contextText } = FieldMatcher.extractIdentifiers(input);
  assert.equal(match(labelText, contextText), FieldType.PHONE);
});

test('验证码优先于电话、邮箱等字段类型，区分本人联系方式与验证码', () => {
  for (const [name, label, autocomplete] of [
    ['phone', '手机验证码', ''], ['emailCode', '邮箱验证码', ''],
    ['smsCode', '', ''], ['otp', '', ''], ['phone', '', 'one-time-code'],
  ]) {
    assert.equal(FieldMatcher.matchFieldType(name, '', '', label, 'tel', autocomplete).fieldType, FieldType.UNKNOWN, name);
  }
  assert.equal(match('phone'), FieldType.PHONE);
});

test('学校、学院与学历不再互相覆盖', () => {
  assert.equal(match('college'), FieldType.COLLEGE);
  assert.equal(match('school'), FieldType.SCHOOL);
  assert.equal(match('degree'), FieldType.DEGREE);
});

test('毕业专业、学历与入学毕业时间按字段本身的含义区分', () => {
  assert.equal(match('school_start_date'), FieldType.EDUCATION_START_DATE);
  assert.equal(match('school_end_date'), FieldType.GRADUATION_DATE);
  assert.equal(match('毕业专业'), FieldType.MAJOR);
  assert.equal(match('毕业学历'), FieldType.DEGREE);
  assert.equal(match('毕业院校'), FieldType.SCHOOL);
  assert.equal(match('毕业证书编号'), FieldType.UNKNOWN);
  assert.equal(match('school_major'), FieldType.MAJOR);
  assert.equal(match('school_degree'), FieldType.DEGREE);
  assert.equal(match('school_gpa'), FieldType.GPA);
  assert.equal(match('graduation_school'), FieldType.SCHOOL);
  assert.equal(match('education[0].school_name'), FieldType.SCHOOL);
  assert.equal(match('入学年月', '工作与教育经历'), FieldType.EDUCATION_START_DATE);
  assert.equal(match('预计毕业时间', '工作与教育经历'), FieldType.GRADUATION_DATE);
  assert.equal(match('学校所在地'), FieldType.UNKNOWN);
});

test('专业类别、学历层次与学位分别识别', () => {
  assert.equal(match('major_category'), FieldType.MAJOR_CATEGORY);
  assert.equal(match('学历层次'), FieldType.DEGREE);
  assert.equal(match('graduate_degree_level'), FieldType.DEGREE);
  assert.equal(match('academic_degree'), FieldType.ACADEMIC_DEGREE);
  assert.equal(match('授予学位'), FieldType.ACADEMIC_DEGREE);
});

test('政治面貌使用独立字段类型', () => {
  assert.equal(match('political_status'), FieldType.POLITICAL_STATUS);
  assert.equal(match('政治面貌'), FieldType.POLITICAL_STATUS);
});

test('项目经历字段映射到独立项目类型', () => {
  assert.equal(match('name', '项目经历 project'), FieldType.PROJECT_NAME);
  assert.equal(match('project_role', '项目经历'), FieldType.PROJECT_ROLE);
  assert.equal(match('start_date', '项目经历'), FieldType.PROJECT_START_DATE);
  assert.equal(match('description', '项目经历'), FieldType.PROJECT_DESCRIPTION);
});

test('工作描述即使位于含项目文案的模块也保持工作经历语义', () => {
  assert.equal(match('description', '工作经历 项目经验'), FieldType.DESCRIPTION);
  assert.equal(match('工作描述', '项目经历'), FieldType.DESCRIPTION);
});

test('带 name 后缀和数组下标的经历字段优先使用具体含义', () => {
  assert.equal(match('company_name'), FieldType.COMPANY);
  assert.equal(match('work[0].company_name'), FieldType.COMPANY);
  assert.equal(match('work[1].position_name'), FieldType.POSITION);
  assert.equal(match('project_name', '实习经历'), FieldType.PROJECT_NAME);
  assert.equal(match('projects[2].name', '实习经历'), FieldType.PROJECT_NAME);
  assert.equal(match('project_start_date', '实习经历'), FieldType.PROJECT_START_DATE);
  assert.equal(match('实习内容'), FieldType.DESCRIPTION);
  assert.equal(match('岗位职责'), FieldType.DESCRIPTION);
  assert.equal(match('职位描述'), FieldType.DESCRIPTION);
  assert.equal(FieldMatcher.matchFieldType('name', '', '', '项目名称', 'text', 'name').fieldType, FieldType.PROJECT_NAME);
});

test('日期、证件号和职位不能代填原因、有效期或求职意向', () => {
  assert.equal(match('离职原因'), FieldType.UNKNOWN);
  assert.equal(match('离职时间'), FieldType.END_DATE);
  assert.equal(match('入职意向'), FieldType.UNKNOWN);
  assert.equal(match('身份证有效期'), FieldType.UNKNOWN);
  assert.equal(match('申请职位'), FieldType.UNKNOWN);
  assert.equal(match('应聘岗位'), FieldType.UNKNOWN);
});

test('推荐人和证明人字段不会套用候选人本人资料', () => {
  const refereePhone = FieldMatcher.matchFieldType(
    'referee_phone', '', '', '推荐人电话', 'tel', '', '推荐人信息',
  );
  const referenceName = FieldMatcher.matchFieldType(
    'reference_name', '', '', '证明人姓名', 'text', 'name', '证明人信息',
  );
  assert.equal(refereePhone.fieldType, FieldType.UNKNOWN);
  assert.equal(referenceName.fieldType, FieldType.UNKNOWN);
});

test('交换生、语言、证件类型和学历选中值不能借用其它字段', () => {
  for (const label of ['该学历是否为交换生', '语言能力', '英语能力', '证件类型', '居民身份证', '大学本科']) {
    assert.equal(match(label), FieldType.UNKNOWN, label);
  }
  assert.equal(match('证件号码'), FieldType.ID_CARD);
  assert.equal(match('成绩排名'), FieldType.RANKING);
  assert.equal(match('GPA-BASE'), FieldType.UNKNOWN);
  assert.equal(match('描述', '竞赛'), FieldType.UNKNOWN);
  assert.equal(match('description'), FieldType.UNKNOWN);
  assert.equal(match('department', '工作经历'), FieldType.UNKNOWN);
});

test('项目角色、描述与实习混合模块的日期按语义分开', () => {
  assert.equal(match('在项目中担任的角色'), FieldType.PROJECT_ROLE);
  assert.equal(match('描述', '项目经历'), FieldType.PROJECT_DESCRIPTION);
  assert.equal(match('请输入描述内容', '项目经历'), FieldType.PROJECT_DESCRIPTION);
  assert.equal(match('描述', '实习经历'), FieldType.DESCRIPTION);
  assert.equal(match('起始日期', '教育情况'), FieldType.EDUCATION_START_DATE);
  assert.equal(match('结束日期', '教育情况'), FieldType.GRADUATION_DATE);
  assert.equal(match('起始日期', '实习/项目经历'), FieldType.START_DATE);
  assert.equal(match('职位或职责', '实习/项目经历'), FieldType.POSITION);
  assert.equal(match('公司或组织名称', '实习/项目经历'), FieldType.COMPANY);
});
