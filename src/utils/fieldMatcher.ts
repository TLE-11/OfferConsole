import { FIELD_PATTERNS } from '../shared/constants';
import { FieldType } from '../shared/types';

type MatchResult = { fieldType: FieldType; confidence: number };

function normalize(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\[\d*\]|[_./\\[\]-]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

function containsPattern(text: string, pattern: string): boolean {
  const value = normalize(pattern);
  if (!value) return false;
  if (/[\u3400-\u9fff]/.test(value)) return text.includes(value);
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*');
  return new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`, 'i').test(text);
}

export class FieldMatcher {
  static isVerificationCode(name: string, id: string, placeholder: string, label: string, autocomplete: string): boolean {
    const text = normalize([name, id, placeholder, label, autocomplete].join(' '));
    return /验证码|校验码|动态码|一次性密码|(?:^|\s)(?:otp|captcha|one\s*time\s*code|(?:sms|email|mobile|phone|verify|verification|validation|security|auth)\s*code)(?:$|\s)/.test(text);
  }

  static isThirdPartyContact(name: string, id: string, placeholder: string, label: string, context: string): boolean {
    const text = normalize([name, id, placeholder, label, context].join(' '));
    return /(?:紧急|应急|家庭)\s*(?:联系|联络|电话|手机|姓名)|家庭成员|家属|父亲|母亲|父母|家长|监护人|推荐人|证明人|介绍人/.test(text)
      || /(?:^|\s)(?:emergency(?:contact)?(?:phone|mobile|name|email|tel)?|guardian|referrer|referee|reference|father|mother|parent|family\s*(?:member|contact))(?:$|\s)/.test(text);
  }

  static matchFieldType(
    name: string, id: string, placeholder: string, labelText: string,
    type: string, autocomplete: string, contextText = '',
  ): MatchResult {
    const unknown = { fieldType: FieldType.UNKNOWN, confidence: 0 };
    if (FieldMatcher.isVerificationCode(name, id, placeholder, labelText, autocomplete)
      || FieldMatcher.isThirdPartyContact(name, id, placeholder, labelText, contextText)) return unknown;

    const primary = normalize([name, id, placeholder, labelText, autocomplete].join(' '));
    const htmlType = type.toLowerCase();
    // 附件只认文件控件，文本框也可能以 resumeInfo 开头。
    if (htmlType === 'file') return { fieldType: FieldType.RESUME_FILE, confidence: 0.9 };
    // 问题中的“学历”“能力”以及已选选项，不能当成可以写入的资料字段。
    if (/交换生|是否交换|(?:语言|外语|英语|日语)能力|证件(?:类型|种类)|身份证类型/.test(primary)
      || /^(?:居民身份证|大学本科|大学专科|硕士研究生|博士研究生)$/.test(primary)) return unknown;
    if (/成绩排名|专业排名|年级排名|班级排名|(?:^|\s)ranking(?:$|\s)/.test(primary)) {
      return { fieldType: FieldType.RANKING, confidence: 0.98 };
    }
    if (/(?:身份证|证件)(?:有效期|到期|签发)|(?:申请|应聘|期望|意向|目标)(?:的)?(?:岗位|职位)|(?:岗位|职位)意向/.test(primary)) return unknown;
    if (htmlType === 'email' || containsPattern(primary, 'email')) return { fieldType: FieldType.EMAIL, confidence: 1 };
    if (htmlType === 'tel' || /(?:^|\s)(?:phone|mobile|tel|telephone|cellphone)(?:$|\s)|手机|电话/.test(primary)) {
      return { fieldType: FieldType.PHONE, confidence: htmlType === 'tel' ? 1 : 0.98 };
    }
    if (containsPattern(normalize(autocomplete), 'bday')) return { fieldType: FieldType.BIRTH_DATE, confidence: 0.98 };

    // 先看控件本身，只有缺少经历类型时才借用所在模块的标题。
    const project = /项目|(?:^|\s)projects?(?:$|\s)/;
    const education = /教育|学校|院校|大学|学院|入学|毕业|(?:^|\s)(?:education|school|university|college|academic|graduation)(?:$|\s)/;
    const work = /工作|实习|公司|单位|入职|离职|岗位|职位|(?:^|\s)(?:work|job|company|employer|intern|internship|employment)(?:$|\s)/;
    const context = project.test(primary) || education.test(primary) || work.test(primary)
      ? primary : normalize(contextText);
    const isStart = /开始|起始|(?:入学|入职)(?:时间|日期|年|月|$)|(?:^|\s)(?:start|from|begin|since|enroll|enrol|admission)(?:$|\s)/.test(primary);
    const isEnd = /结束|终止|(?:毕业|离职)(?:时间|日期|年|月)|(?:预计毕业|离职)$|(?:^|\s)(?:end|to|until|finish|graduation\s*(?:date|year|month|time))(?:$|\s)/.test(primary);

    // 日期、专业等字段也常带 school 前缀，company_name 中的 name 也不代表本人姓名。
    if (/(?:工作|实习|岗位|职位)(?:内容|描述|职责)/.test(primary)) return { fieldType: FieldType.DESCRIPTION, confidence: 0.98 };
    if (/部门名称|所在部门/.test(primary) || (work.test(context) && containsPattern(primary, 'department'))) return unknown;
    if (/公司名称|公司或组织名称|单位名称|(?:^|\s)(?:company|employer|organization)\s*name(?:$|\s)/.test(primary)) return { fieldType: FieldType.COMPANY, confidence: 0.98 };
    if (/职位名称|职位或职责|岗位名称|(?:^|\s)(?:position|job|post)\s*(?:name|title)(?:$|\s)/.test(primary)) return { fieldType: FieldType.POSITION, confidence: 0.98 };
    if (/学校所在地|院校所在地|(?:学校|院校|公司|单位)(?:所在)?(?:地址|地点|城市)|(?:^|\s)(?:school|company|university)\s+(?:location|address|city)(?:$|\s)/.test(primary)) return unknown;
    if (project.test(context) && !work.test(context) && !education.test(context)) {
      if (/项目名称|(?:^|\s)(?:project\s*name|name)(?:$|\s)/.test(primary)) return { fieldType: FieldType.PROJECT_NAME, confidence: 0.98 };
      if (/项目角色|项目职责|项目中担任的角色|(?:^|\s)(?:project\s*role|role)(?:$|\s)/.test(primary)) return { fieldType: FieldType.PROJECT_ROLE, confidence: 0.98 };
      if (isStart) return { fieldType: FieldType.PROJECT_START_DATE, confidence: 0.96 };
      if (isEnd) return { fieldType: FieldType.PROJECT_END_DATE, confidence: 0.96 };
      if (/项目成果|项目业绩|(?:^|\s)(?:achievement|result|outcome)s?(?:$|\s)/.test(primary)) return { fieldType: FieldType.PROJECT_ACHIEVEMENTS, confidence: 0.96 };
      if (/技术栈|项目技术|(?:^|\s)(?:technologies|technology|tech\s*stack)(?:$|\s)/.test(primary)) return { fieldType: FieldType.PROJECT_TECHNOLOGIES, confidence: 0.96 };
      if (/项目描述|项目内容|^(?:请输入)?描述(?:内容)?$|(?:^|\s)(?:description|detail|content)(?:$|\s)/.test(primary)) return { fieldType: FieldType.PROJECT_DESCRIPTION, confidence: 0.96 };
    }

    if (/学历类型|学习形式|培养方式|(?:^|\s)(?:education\s*type|study\s*type)(?:$|\s)/.test(primary)) return { fieldType: FieldType.EDUCATION_TYPE, confidence: 1 };
    if (/专业类别|专业大类|学科类别|学科门类|一级学科|所属专业类|(?:^|\s)(?:major\s*category|discipline\s*category)(?:$|\s)/.test(primary)) return { fieldType: FieldType.MAJOR_CATEGORY, confidence: 1 };
    if (/学位名称|授予学位|学位|(?:^|\s)(?:academic\s*degree|degree\s*awarded)(?:$|\s)/.test(primary)) return { fieldType: FieldType.ACADEMIC_DEGREE, confidence: 1 };
    if (/学历层次|毕业学历|教育程度|(?:^|\s)(?:degree(?:\s*level)?|education\s*level)(?:$|\s)/.test(primary)) return { fieldType: FieldType.DEGREE, confidence: 1 };
    if (/gpa\s*base|绩点满分|满分绩点/.test(normalize(name + ' ' + id + ' ' + labelText))) return unknown;
    if (/绩点|(?:^|\s)gpa(?:$|\s)/.test(primary)) return { fieldType: FieldType.GPA, confidence: 0.98 };
    if (/专业技能/.test(primary)) return { fieldType: FieldType.SKILLS, confidence: 0.98 };
    if (/毕业专业|专业名称|所学专业|(?:^|\s)major(?:$|\s)/.test(primary)) return { fieldType: FieldType.MAJOR, confidence: 0.98 };
    if (education.test(context) && !work.test(context)) {
      if (isEnd) return { fieldType: FieldType.GRADUATION_DATE, confidence: 0.96 };
      if (isStart) return { fieldType: FieldType.EDUCATION_START_DATE, confidence: 0.96 };
    }
    if (work.test(context) && !education.test(context) && !/地点|地址|location|city/.test(primary)) {
      if (isEnd) return { fieldType: FieldType.END_DATE, confidence: 0.96 };
      if (isStart) return { fieldType: FieldType.START_DATE, confidence: 0.96 };
    }
    if (/学院|院系|系别|(?:^|\s)(?:college|department|faculty|school\s*of)(?:$|\s)/.test(primary)) return { fieldType: FieldType.COLLEGE, confidence: 0.98 };
    if (/学校|院校|大学|(?:^|\s)(?:school|university|alma)(?:$|\s)/.test(primary)) return { fieldType: FieldType.SCHOOL, confidence: 0.98 };
    if (/政治面貌|政治状态|政治身份|党派|(?:^|\s)(?:political\s*status|political\s*affiliation)(?:$|\s)/.test(primary)) return { fieldType: FieldType.POLITICAL_STATUS, confidence: 1 };
    if (/身份证|证件号|(?:^|\s)(?:id\s*card|identity\s*card|id\s*number)(?:$|\s)/.test(primary)) return { fieldType: FieldType.ID_CARD, confidence: 0.98 };
    if (containsPattern(normalize(autocomplete), 'name')) return { fieldType: FieldType.NAME, confidence: 0.98 };

    let best: MatchResult = { fieldType: FieldType.UNKNOWN, confidence: 0 };
    let tied = false;
    for (const [fieldType, patterns] of Object.entries(FIELD_PATTERNS)) {
      for (const pattern of patterns) {
        if (!containsPattern(primary, pattern)) continue;
        const confidence = normalize(pattern) === primary ? 0.97 : 0.9;
        if (confidence > best.confidence) {
          best = { fieldType: fieldType as FieldType, confidence };
          tied = false;
        } else if (confidence === best.confidence && fieldType !== best.fieldType) tied = true;
      }
    }
    // 独立的“描述”也可能是竞赛、作品或奖项说明，不能默认取工作经历。
    if (!tied && best.fieldType === FieldType.DESCRIPTION) {
      if (project.test(context) && !work.test(context) && !education.test(context)) {
        return { fieldType: FieldType.PROJECT_DESCRIPTION, confidence: 0.96 };
      }
      if (!work.test(context)) return unknown;
    }
    // 保留附件词和普通字段的冲突保护，避免把 attachment_name 当作候选人姓名。
    return tied || best.fieldType === FieldType.RESUME_FILE ? unknown : best;
  }

  static extractIdentifiers(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): {
    name: string; id: string; placeholder: string; labelText: string;
    type: string; autocomplete: string; contextText: string;
  } {
    const container = element.closest<HTMLElement>('[data-form-field-id], [data-form-field-name], [data-form-field-i18n-name]');
    const dataNames = [element.getAttribute('data-form-field-name') || '', element.getAttribute('data-form-field-id') || '', container?.getAttribute('data-form-field-name') || '', container?.getAttribute('data-form-field-id') || ''].filter(Boolean);
    const name = [element.getAttribute('name') || '', ...dataNames].filter(Boolean).join(' ');
    const id = [element.id || '', element.getAttribute('data-form-field-id') || '', container?.getAttribute('data-form-field-id') || ''].filter(Boolean).join(' ');
    const placeholder = element.getAttribute('placeholder') || '';
    const type = element.getAttribute('type') || '';
    const autocomplete = element.getAttribute('autocomplete') || '';
    const root = element.getRootNode() as Document | ShadowRoot;
    let labelText = element.id ? (root.querySelector(`label[for="${CSS.escape(element.id)}"]`)?.textContent || '') : '';
    const labelledBy = element.getAttribute('aria-labelledby');
    labelText ||= labelledBy
      ? labelledBy.split(/\s+/).map(ref => root.getElementById(ref)?.textContent || '').join(' ')
      : '';
    labelText ||= element.closest('label')?.textContent || '';
    labelText ||= element.getAttribute('aria-label') || '';
    labelText ||= container?.querySelector('.ud-formily-item-label label, .ud-formily-item-label, label')?.textContent || '';
    labelText ||= [element.getAttribute('data-form-field-i18n-name') || '', container?.getAttribute('data-form-field-i18n-name') || ''].filter(Boolean).join(' ');
    labelText ||= getNearbyLabelText(element);
    const module = element.closest<HTMLElement>('[class*=applyFormModuleWrapper], section, fieldset, [role=group]');
    const heading = module?.querySelector('h1, h2, h3, h4, legend, [class*=title]')?.textContent || '';
    const localContainer = container || element.closest<HTMLElement>(
      '[class*=formItem], [class*=form-item], [class*=field], [role=group], fieldset',
    );
    // fieldset 等大容器的全文会带上其他问题，只共享分组标题。
    const localText = localContainer && localContainer.querySelectorAll('input:not([type="hidden"]), textarea, select').length <= 1
      ? String(localContainer.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 240)
      : '';
    const contextText = `${heading} ${module?.getAttribute('aria-label') || ''} ${localText}`.replace(/\s+/g, ' ').trim();
    return {
      name,
      id,
      placeholder,
      labelText: labelText.replace(/\s+/g, ' ').trim().slice(0, 180),
      type,
      autocomplete,
      contextText,
    };
  }
}

function getNearbyLabelText(element: Element): string {
  const usable = (candidate: Element | null): string => {
    if (!candidate || candidate.contains(element) || candidate.querySelector('input, textarea, select')) return '';
    const text = (candidate.textContent || '').replace(/\s+/g, ' ').trim();
    if (/^\d+\s*\/\s*\d+$|^请选择|^请输入|^添加|^删除/.test(text)
      || candidate.matches('button, [role=button], [role=option], [aria-selected], [class*="selected" i]')) return '';
    return text.length >= 2 && text.length <= 120 && /[\p{L}\p{N}]/u.test(text) ? text : '';
  };

  const sibling = usable(element.previousElementSibling);
  if (sibling) return sibling;
  let current = element.parentElement;
  for (let depth = 0; current && depth < 6; depth++, current = current.parentElement) {
    if (current.querySelectorAll('input:not([type="hidden"]), textarea, select').length > 2) break;
    const direct = Array.from(current.children)
      .filter(child => !child.contains(element))
      .map(usable)
      .find(Boolean);
    if (direct) return direct;
  }
  return '';
}
