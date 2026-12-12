import { findLogicalFormBlock, findSectionModule, getDateRangeSide, type FormSection } from './formSections';
import type { DetectedField, FillPreviewItem, LearnedFieldValue, UserProfile } from '../shared/types';
import { FieldType } from '../shared/types';
import { GENDER_OPTIONS } from '../shared/constants';
import { adaptDateValue, areEquivalentDates, findDateOptionIndex } from '../utils/dateValue';
import {
  dropdownValueMatches,
  findBestDropdownOptionIndex,
  normalizeDropdownText,
  splitCascaderValue,
  splitMultiDropdownValue,
} from '../utils/dropdownOption';
import { FieldMatcher } from '../utils/fieldMatcher';
import { getChineseFieldLabel } from '../shared/fieldLabels.ts';
import {
  type FormControl,
  getChoiceGroup,
  getChoiceLabel,
  getChoiceQuestion,
  getControlOptions,
  getLogicalControlValue,
  doesChoiceMatch,
  isChoiceControl,
  normalizeComparable,
} from './controlSemantics';

export interface FillFailure {
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  signature: string;
  fieldType: string;
  label: string;
  attemptedValue: string;
}

const EDUCATION_FIELD_TYPES = new Set<FieldType>([
  FieldType.SCHOOL,
  FieldType.COLLEGE,
  FieldType.EDUCATION_TYPE,
  FieldType.MAJOR,
  FieldType.MAJOR_CATEGORY,
  FieldType.DEGREE,
  FieldType.ACADEMIC_DEGREE,
  FieldType.GPA,
  FieldType.EDUCATION_START_DATE,
  FieldType.GRADUATION_DATE,
]);

const EXPERIENCE_FIELD_TYPES = new Set<FieldType>([
  FieldType.COMPANY,
  FieldType.POSITION,
  FieldType.START_DATE,
  FieldType.END_DATE,
  FieldType.DESCRIPTION,
]);

const PROJECT_FIELD_TYPES = new Set<FieldType>([
  FieldType.PROJECT_NAME,
  FieldType.PROJECT_ROLE,
  FieldType.PROJECT_START_DATE,
  FieldType.PROJECT_END_DATE,
  FieldType.PROJECT_DESCRIPTION,
  FieldType.PROJECT_ACHIEVEMENTS,
  FieldType.PROJECT_TECHNOLOGIES,
]);

export class FormFiller {
  private previousValues = new Map<
    HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    { value: string; checked?: boolean; selectedIndex?: number }
  >();
  private written = new Set<FormControl>();
  private failures = new Map<Element, FillFailure>();

  beginFillSession(): void {
    this.previousValues.clear();
    this.failures.clear();
    this.written.clear();
  }

  private recordSuccess(element: FormControl): void {
    this.written.add(element);
    this.failures.delete(element);
  }

  getFilledCount(): number {
    return Array.from(this.written).filter(element => element.isConnected && getLogicalControlValue(element)).length;
  }

  getLastFailures(): FillFailure[] {
    return Array.from(this.failures.values()).filter(item => item.element.isConnected);
  }

  markUnresolvedField(
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    label = '',
  ): void {
    if (this.failures.has(element)) return;
    this.recordFailure(element, '', 'unknown', label);
  }

  getFieldSignature(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): string {
    const container = element.closest<HTMLElement>(
      '[data-form-field-id], [data-form-field-name], [data-form-field-i18n-name], [class*=formItem], [class*=applyFormItem]'
    );
    const identifiers = FieldMatcher.extractIdentifiers(element);
    const source = (isChoiceControl(element) ? [
      element.type,
      element.name,
      getChoiceQuestion(element),
      getControlOptions(element).join('|'),
      identifiers.contextText,
    ] : [
      element.name,
      element.id,
      element.getAttribute('data-form-field-name') || '',
      element.getAttribute('data-form-field-id') || '',
      container?.getAttribute('data-form-field-name') || '',
      container?.getAttribute('data-form-field-id') || '',
      element.getAttribute('aria-label') || '',
      element.getAttribute('placeholder') || '',
      identifiers.labelText,
      identifiers.contextText,
      element instanceof HTMLSelectElement ? getControlOptions(element).join('|') : '',
      element.type || element.tagName,
      getDateRangeSide(element) || '',
    ]).map(value => value.trim().toLowerCase()).filter(Boolean).join('\u001f');
    let hash = 0x811c9dc5;
    for (let index = 0; index < source.length; index++) {
      hash ^= source.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return `field-v2-${(hash >>> 0).toString(16).padStart(8, '0')}`;
  }

  getCorrectionOptions(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): string[] {
    return getControlOptions(element);
  }

  getLearnedValue(entry: LearnedFieldValue | undefined, profile: UserProfile): string {
    if (!entry) return '';
    if (!entry.profilePath) return entry.value;
    const resolved = readProfilePath(profile, entry.profilePath);
    return typeof resolved === 'string' && resolved.trim() ? resolved : entry.value;
  }

  async undoLastFill(): Promise<number> {
    let restored = 0;
    for (const [element, snapshot] of Array.from(this.previousValues.entries()).reverse()) {
      if (!element.isConnected) continue;
      if (element instanceof HTMLInputElement && snapshot.checked !== undefined) {
        element.checked = snapshot.checked;
      }
      if (element instanceof HTMLSelectElement && snapshot.selectedIndex !== undefined) {
        element.selectedIndex = snapshot.selectedIndex;
      } else if (element instanceof HTMLInputElement && element.getAttribute('role') === 'combobox') {
        if (snapshot.value) {
          await this.fillGenericCombobox(element, snapshot.value);
        } else {
          this.fillInputField(element, '');
        }
      } else if (!(element instanceof HTMLInputElement && ['radio', 'checkbox'].includes(element.type))) {
        this.fillInputField(element as HTMLInputElement | HTMLTextAreaElement, snapshot.value);
      }
      this.triggerEvents(element);
      restored++;
    }
    this.previousValues.clear();
    return restored;
  }
  // 字节等网申页面常见模式：经历条目需要先点击“添加”才会出现空白行
  async prepareDynamicSections(profile: UserProfile): Promise<void> {
    await this.ensureRows('education', profile.education.length);
    await this.ensureRows('experience', profile.experience.length);
    await this.ensureRows('projects', profile.projects.length);
  }

  async fillElementValues(
    values: Array<{
      element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      value: string;
    }>,
    shouldContinue: () => boolean = () => true
  ): Promise<number> {
    let filledCount = 0;

    for (const item of values) {
      if (!shouldContinue()) break;
      if (!item.value) continue;
      if (await this.fillField(item.element, item.value)) {
        this.recordSuccess(item.element);
        filledCount++;
      } else {
        this.recordFailure(item.element, item.value, 'aiMatched');
      }
    }

    return filledCount;
  }

  async fillFocusedControl(
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    value: string
  ): Promise<boolean> {
    if (!element.isConnected || element.disabled) return false;

    const written = await this.fillField(element, value);
    if (!written) return false;
    await this.wait(100);

    if (element.tagName === 'SELECT') {
      const select = element as HTMLSelectElement;
      const selectedText = select.options[select.selectedIndex]?.text || '';
      return select.value === value || selectedText === value;
    }

    if (isChoiceControl(element)) {
      return Boolean(getLogicalControlValue(element));
    }

    if (element.getAttribute('role') === 'combobox' && element.closest('.ud__select')) {
      const container = element.closest<HTMLElement>(
        '[data-form-field-id], [data-form-field-name], [data-form-field-i18n-name]'
      );
      const selectedText = (
        container?.querySelector('.ud__select__selector__selectItem')?.textContent || ''
      ).trim();
      return selectedText === value || element.value === value;
    }

    return element.value === value;
  }

  // 先按完整 DOM 确定每一行的资料，最后才排除非空项。预览与写入使用同一份规则。
  private buildFillPlan(
    fields: DetectedField[],
    profile: UserProfile,
    learnedValues: Record<string, LearnedFieldValue>,
  ) {
    const educationIndexes: Partial<Record<FieldType, number>> = {};
    const rows = this.getRepeatedSectionIndexes(fields);
    return fields.flatMap(field => {
      const { element } = field;
      const type = field.fieldType as FieldType;
      const ordinal = this.getNextEducationIndex(type, educationIndexes);
      if (!element.isConnected || getLogicalControlValue(element)) return [];
      const row = rows.get(field);
      const education = ordinal === undefined ? undefined
        : this.resolveEducationIndexForElement(element, profile, row ?? ordinal);
      const experience = EXPERIENCE_FIELD_TYPES.has(type) ? row : undefined;
      const project = PROJECT_FIELD_TYPES.has(type) ? row : undefined;
      if (this.isExhaustedRepeatedField(type, profile, education, experience, project)) return [];
      const learned = this.getLearnedValue(learnedValues[this.getFieldSignature(element)], profile);
      const value = learned || this.getValueForField(type, profile, education, experience, project);
      return [{ element, fieldType: type, value, side: getDateRangeSide(element) }];
    });
  }

  async fillForm(
    fields: DetectedField[],
    profile: UserProfile,
    learnedValues: Record<string, LearnedFieldValue> = {},
    skip?: Set<FormControl>,
  ): Promise<void> {
    const plan = this.buildFillPlan(fields, profile, learnedValues);
    // 范围控件先填结束端，避免触发“开始时间不能晚于结束时间”校验。
    plan.sort((a, b) => Number(b.side === 'end') - Number(a.side === 'end'));
    for (const { element, fieldType, value } of plan) {
      if (skip?.has(element) || !element.isConnected || getLogicalControlValue(element)) continue;
      try {
        if (value && await this.fillField(element, value)) {
          this.recordSuccess(element);
        } else if (element instanceof HTMLInputElement && element.type === 'radio' && this.isRadioGroupSatisfied(element)) {
          this.failures.delete(element);
        } else {
          this.recordFailure(element, value || '', fieldType);
        }
      } catch (error) {
        if (element.isConnected) this.recordFailure(element, value || '', fieldType);
        console.error(`Failed to fill field ${fieldType}:`, error);
      }
    }
  }

  buildFillPreview(
    fields: DetectedField[],
    profile: UserProfile,
    learnedValues: Record<string, LearnedFieldValue> = {},
  ): FillPreviewItem[] {
    return this.buildFillPlan(fields, profile, learnedValues).flatMap(({ element, fieldType, value }) => {
      if (!value) return [];
      const label = FieldMatcher.extractIdentifiers(element).labelText
        || element.getAttribute('placeholder') || element.name || element.id || fieldType;
      return [{ fieldType, label, value: this.adaptValueForElement(element, value) }];
    });
  }

  private recordFailure(
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    attemptedValue: string,
    fieldType: string,
    labelOverride = '',
  ): void {
    const root = element.getRootNode() as Document | ShadowRoot;
    const label = labelOverride
      || (isChoiceControl(element) ? getChoiceQuestion(element) : '')
      || element.getAttribute('aria-label')
      || (element.id ? root.querySelector(`label[for="${CSS.escape(element.id)}"]`)?.textContent : '')
      || element.closest('label')?.textContent
      || element.getAttribute('placeholder')
      || element.name
      || fieldType;
    this.failures.set(element, {
      element,
      signature: this.getFieldSignature(element),
      fieldType,
      label: getChineseFieldLabel(label || fieldType, fieldType),
      attemptedValue,
    });
  }

  private isRadioGroupSatisfied(element: HTMLInputElement): boolean {
    if (!element.name) return element.checked;
    const root = element.getRootNode() as Document | ShadowRoot;
    return Array.from(root.querySelectorAll<HTMLInputElement>(
      `input[type="radio"][name="${CSS.escape(element.name)}"]`
    )).some(choice => choice.checked);
  }

  private async ensureRows(section: Exclude<FormSection, 'personal'>, target: number): Promise<void> {
    if (target === 0) return;
    const anchor = {
      education: FieldType.SCHOOL,
      experience: FieldType.COMPANY,
      projects: FieldType.PROJECT_NAME,
    }[section];
    const countRows = (module: HTMLElement) => Array.from(module.querySelectorAll<FormControl>(
      'input:not([type="hidden"]), textarea, select',
    )).filter(element => element.getClientRects().length && this.getMatchedFieldType(element) === anchor).length;

    let module = findSectionModule(section);
    if (!module) return;
    if (section === 'experience') {
      const none = Array.from(module.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
        .find(box => /(?:没有|暂无|无)(?:实习|工作|经历)/.test(this.getCheckboxLabel(box)));
      if (none && !none.disabled && (none.checked || none.getAttribute('aria-checked') === 'true')) {
        none.click();
        await this.waitFor(() => !none.checked && none.getAttribute('aria-checked') !== 'true', 600);
        module = findSectionModule(section);
        if (!module) return;
      }
    }

    for (let attempt = 0; attempt < target; attempt++) {
      const before = countRows(module);
      if (before >= target) break;
      const add = Array.from(module.querySelectorAll('button')).find(button => {
        const text = button.textContent?.trim() || '';
        return /^(?:[+＋]\s*)?(?:添加|新增|add\b|new\b)/i.test(text)
          && !/删除|移除|remove|delete|提交|submit/i.test(text)
          && (!button.form || button.type === 'button')
          && button.getClientRects().length && !button.disabled && button.getAttribute('aria-disabled') !== 'true';
      });
      if (!add) break;
      add.click();
      // 等待真实行数增加。按钮未生效时停止，避免重试制造大量空行。
      const advanced = await this.waitFor(() => {
        const current = module?.isConnected ? module : findSectionModule(section);
        return Boolean(current && countRows(current) > before);
      }, 1200);
      if (!advanced) break;
      module = findSectionModule(section);
      if (!module) break;
    }
  }

  private getMatchedFieldType(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): FieldType {
    const identifiers = FieldMatcher.extractIdentifiers(element);
    return FieldMatcher.matchFieldType(
      identifiers.name,
      identifiers.id,
      identifiers.placeholder,
      identifiers.labelText,
      identifiers.type,
      identifiers.autocomplete,
      identifiers.contextText,
    ).fieldType;
  }

  private getCheckboxLabel(checkbox: HTMLInputElement): string {
    const root = checkbox.getRootNode() as Document | ShadowRoot;
    return [
      checkbox.id ? root.querySelector(`label[for="${CSS.escape(checkbox.id)}"]`)?.textContent || '' : '',
      checkbox.closest('label')?.textContent || '',
      checkbox.parentElement?.querySelectorAll('input').length === 1 ? checkbox.parentElement.textContent || '' : '',
      checkbox.getAttribute('aria-label') || '',
    ].join(' ').replace(/\s+/g, ' ').trim();
  }

  private wait(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
    if (predicate()) return Promise.resolve(true);
    return new Promise(resolve => {
      let settled = false;
      const finish = (result: boolean) => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        window.clearTimeout(timer);
        resolve(result);
      };
      const observer = new MutationObserver(() => {
        if (predicate()) finish(true);
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'aria-expanded', 'aria-selected', 'value'],
      });
      const timer = window.setTimeout(() => finish(predicate()), timeoutMs);
    });
  }

  private getNextEducationIndex(
    fieldType: FieldType,
    educationIndexes: Partial<Record<FieldType, number>>
  ): number | undefined {
    if (!EDUCATION_FIELD_TYPES.has(fieldType)) return undefined;

    const index = educationIndexes[fieldType] ?? 0;
    educationIndexes[fieldType] = index + 1;
    return index;
  }

  private resolveEducationIndexForElement(
    element: Element,
    profile: UserProfile,
    fallbackIndex: number,
  ): number {
    const hint = this.getEducationLevelHint(element);
    if (!hint) return fallbackIndex;

    const matches = profile.education
      .map((education, index) => ({ index, level: this.classifyEducationLevel(`${education.degree} ${education.academicDegree || ''}`) }))
      .filter(item => item.level === hint);
    return matches[fallbackIndex]?.index ?? matches[0]?.index ?? fallbackIndex;
  }

  private getEducationLevelHint(element: Element): string | null {
    const identifiers = FieldMatcher.extractIdentifiers(
      element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    );
    const direct = this.classifyEducationLevel(
      `${identifiers.name} ${identifiers.id} ${identifiers.placeholder} ${identifiers.labelText}`,
    );
    if (direct) return direct;

    let current: Element | null = element.parentElement;
    for (let depth = 0; current && depth < 7; depth += 1, current = current.parentElement) {
      const ownLabels = Array.from(current.children)
        .filter(child => /^(H[1-6]|LEGEND)$/.test(child.tagName) || child.getAttribute('role') === 'heading')
        .map(child => child.textContent || '')
        .join(' ');
      // 下拉选项和相邻卡片的文字不能作为当前学历的依据。
      const text = `${current.getAttribute('aria-label') || ''} ${current.getAttribute('data-form-field-name') || ''} ${ownLabels}`;
      const level = this.classifyEducationLevel(text);
      if (level) return level;
    }
    return null;
  }

  private classifyEducationLevel(value: string): string | null {
    const text = value.toLowerCase().replace(/博士研究生/g, '博士').replace(/\s+/g, ' ');
    const levels = [
      { key: 'phd', pattern: /博士|ph\.?d|doctorate/ },
      { key: 'master', pattern: /硕士|研究生|master|postgraduate|(?:^|[^a-z])graduate(?:[^a-z]|$)/ },
      { key: 'bachelor', pattern: /本科|学士|bachelor|undergraduate/ },
      { key: 'associate', pattern: /大专|专科|associate/ },
      { key: 'highschool', pattern: /高中|中专|high school/ },
    ].filter(item => item.pattern.test(text));
    return levels.length === 1 ? levels[0].key : null;
  }

  // 行容器优先。没有整行容器时按同类字段的出现次序对应，不能假设公司名始终在职位前面。
  private getRepeatedSectionIndexes(fields: DetectedField[]): Map<DetectedField, number> {
    const indexes = new Map<DetectedField, number>();
    for (const [types, anchor] of [
      [EDUCATION_FIELD_TYPES, FieldType.SCHOOL],
      [EXPERIENCE_FIELD_TYPES, FieldType.COMPANY],
      [PROJECT_FIELD_TYPES, FieldType.PROJECT_NAME],
    ] as const) {
      const members = fields.filter(field => types.has(field.fieldType as FieldType));
      if (!members.length) continue;
      const anchors = members.filter(field => field.fieldType === anchor);
      // 单独的最高学历等字段仍按自己的出现次序匹配。
      if (anchor === FieldType.SCHOOL && anchors.length < 2) continue;

      const controls = members.map(field => field.element);
      const identities = new Map(members.map(field => [field.element, field.fieldType]));
      const blocks = members.map(field => findLogicalFormBlock(field.element, controls, identities));
      const blockIndexes = new Map<HTMLElement, number>();
      const anchorBlocks = new Set(blocks.filter((_, index) => members[index].fieldType === anchor));
      const hasWholeRows = blocks.some((block, index) => members[index].fieldType !== anchor && anchorBlocks.has(block));
      if (anchors.length > 1 && (anchorBlocks.size < anchors.length || !hasWholeRows)) {
        const ordinals = new Map<string, number>();
        for (const field of members) {
          const ordinal = ordinals.get(field.fieldType) ?? 0;
          indexes.set(field, ordinal);
          ordinals.set(field.fieldType, ordinal + 1);
        }
        continue;
      }
      members.forEach((field, index) => {
        const block = blocks[index];
        if (anchor === FieldType.SCHOOL && !anchorBlocks.has(block)) return;
        if (!blockIndexes.has(block)) blockIndexes.set(block, blockIndexes.size);
        indexes.set(field, blockIndexes.get(block)!);
      });
    }
    return indexes;
  }

  private isExhaustedRepeatedField(
    fieldType: FieldType,
    profile: UserProfile,
    educationIndex: number | undefined,
    experienceIndex: number | undefined,
    projectIndex: number | undefined,
  ): boolean {
    if (EDUCATION_FIELD_TYPES.has(fieldType)) return educationIndex !== undefined && educationIndex >= profile.education.length;
    if (EXPERIENCE_FIELD_TYPES.has(fieldType)) return experienceIndex !== undefined && experienceIndex >= profile.experience.length;
    if (PROJECT_FIELD_TYPES.has(fieldType)) return projectIndex !== undefined && projectIndex >= profile.projects.length;
    return false;
  }

  // 根据字段类型获取对应的值
  private getValueForField(
    fieldType: FieldType,
    profile: UserProfile,
    educationIndex = 0,
    experienceIndex = 0,
    projectIndex = 0,
  ): string | null {
    const education = profile.education[educationIndex];
    const experience = profile.experience[experienceIndex];
    const project = profile.projects[projectIndex];
    const educationDates = this.getOrderedDateRange(education?.startDate, education?.endDate);
    const experienceDates = this.getOrderedDateRange(experience?.startDate, experience?.endDate);

    switch (fieldType) {
      case FieldType.NAME:
        return profile.personal.name || null;

      case FieldType.GENDER:
        return this.normalizeGender(profile.personal.gender);

      case FieldType.BIRTH_DATE:
        return profile.personal.birthDate || null;

      case FieldType.PHONE:
        return profile.personal.phone || null;

      case FieldType.EMAIL:
        return profile.personal.email || null;

      case FieldType.WECHAT:
        return profile.personal.wechat || null;

      case FieldType.ID_CARD:
        return profile.personal.idCard || null;

      case FieldType.POLITICAL_STATUS:
        return profile.personal.politicalStatus || null;

      case FieldType.SELF_EVALUATION:
        return profile.personal.selfEvaluation || null;

      case FieldType.SCHOOL:
        return education?.school || null;

      case FieldType.COLLEGE:
        return education?.college || this.inferCollege(education?.school, education?.major) || null;

      case FieldType.EDUCATION_TYPE:
        return education?.educationType || '统招全日制';

      case FieldType.MAJOR:
        return education?.major || null;

      case FieldType.MAJOR_CATEGORY:
        return education?.majorCategory || null;

      case FieldType.DEGREE:
        // 保留用户保存的“硕士研究生/本科”等完整层次；下拉框会再按网站选项匹配同义值。
        return education?.degree || null;

      case FieldType.ACADEMIC_DEGREE:
        return education?.academicDegree || this.inferAcademicDegree(education?.degree) || null;

      case FieldType.GPA:
        return education?.gpa || null;

      case FieldType.EDUCATION_START_DATE:
        return educationDates.start || null;

      case FieldType.GRADUATION_DATE:
        return educationDates.end || null;

      case FieldType.COMPANY:
        return experience?.company || null;

      case FieldType.POSITION:
        return experience?.position || null;

      case FieldType.START_DATE:
        return experienceDates.start || null;

      case FieldType.END_DATE:
        return experienceDates.end || null;

      case FieldType.DESCRIPTION:
        return experience?.description || null;

      case FieldType.PROJECT_NAME:
        return project?.name || null;
      case FieldType.PROJECT_ROLE:
        return project?.role || null;
      case FieldType.PROJECT_START_DATE:
        return project?.startDate || null;
      case FieldType.PROJECT_END_DATE:
        return project?.endDate || null;
      case FieldType.PROJECT_DESCRIPTION:
        return project?.description || null;
      case FieldType.PROJECT_ACHIEVEMENTS:
        return project?.achievements || null;
      case FieldType.PROJECT_TECHNOLOGIES:
        return project?.technologies || null;

      case FieldType.SKILLS:
        return profile.skills.join(', ') || null;

      default:
        return null;
    }
  }

  private getOrderedDateRange(
    startDate?: string,
    endDate?: string
  ): { start: string; end: string } {
    if (!startDate || !endDate) {
      return { start: startDate || '', end: endDate || '' };
    }

    const startKey = this.toComparableDate(startDate);
    const endKey = this.toComparableDate(endDate);

    if (startKey && endKey && startKey > endKey) {
      return { start: endDate, end: startDate };
    }

    return { start: startDate, end: endDate };
  }

  private toComparableDate(value: string): string {
    const match = value.match(/(\d{4})\D{0,3}(\d{1,2})?/);
    if (!match) return '';

    const year = match[1];
    const month = (match[2] || '01').padStart(2, '0');
    return `${year}-${month}`;
  }

  private inferCollege(school?: string, major?: string): string {
    if (school === '北京大学' && major === '计算机科学与技术') {
      return '信息科学技术学院';
    }
    if (school === '浙江大学' && major === '软件工程') {
      return '软件学院';
    }
    if (school === '北京市第四中学') {
      return '理科实验班';
    }
    return '';
  }

  private inferAcademicDegree(degree?: string): string {
    if (/博士/.test(degree || '')) return '博士';
    if (/硕士|研究生/.test(degree || '')) return '硕士';
    if (/本科|学士/.test(degree || '')) return '学士';
    return '';
  }

  // 标准化性别值
  private normalizeGender(gender: string): string | null {
    if (!gender) return null;

    const genderLower = gender.toLowerCase();

    // 检查男性
    if (GENDER_OPTIONS.male.some((opt) => opt.toLowerCase() === genderLower)) {
      return '男';
    }

    // 检查女性
    if (GENDER_OPTIONS.female.some((opt) => opt.toLowerCase() === genderLower)) {
      return '女';
    }

    return gender;
  }

  // 填充单个字段
  private async fillField(
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    value: string
  ): Promise<boolean> {
    if (!element.isConnected || element.disabled) return false;
    this.capturePreviousValue(element);
    const adaptedValue = this.adaptValueForElement(element, value);
    if (element instanceof HTMLInputElement && ['radio', 'checkbox'].includes(element.type)) {
      return this.fillChoiceField(element, adaptedValue);
    }
    if (element.getAttribute('role') === 'combobox'
      || element.closest('.ant-picker, .el-date-editor, .arco-picker, .semi-datepicker, [data-picker]')) {
      return this.fillGenericCombobox(element as HTMLInputElement, adaptedValue);
    }

    // 根据元素类型进行不同的填充
    if (element.tagName === 'SELECT') {
      if (!this.fillSelectField(element as HTMLSelectElement, adaptedValue)) return false;
    } else {
      this.fillInputField(element as HTMLInputElement | HTMLTextAreaElement, adaptedValue);
    }

    if (element.tagName === 'SELECT') {
      const select = element as HTMLSelectElement;
      const selectedOption = select.options[select.selectedIndex];
      return select.selectedIndex >= 0
        && Boolean(selectedOption)
        && (dropdownValueMatches(selectedOption.text, adaptedValue)
          || dropdownValueMatches(selectedOption.value, adaptedValue))
        && select.checkValidity()
        && select.getAttribute('aria-invalid') !== 'true';
    }
    return (element.value === adaptedValue || areEquivalentDates(element.value, adaptedValue))
      && element.checkValidity()
      && element.getAttribute('aria-invalid') !== 'true';
  }

  private capturePreviousValue(
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  ): void {
    if (this.previousValues.has(element)) return;
    this.previousValues.set(element, {
      value: this.readElementValue(element),
      checked: element instanceof HTMLInputElement ? element.checked : undefined,
      selectedIndex: element instanceof HTMLSelectElement ? element.selectedIndex : undefined,
    });
  }

  private readElementValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): string {
    if (isChoiceControl(element)) return getLogicalControlValue(element);
    if (element instanceof HTMLSelectElement) {
      return element.options[element.selectedIndex]?.text?.trim() || element.value;
    }
    if (element instanceof HTMLInputElement && element.getAttribute('role') === 'combobox') {
      const trigger = element.closest<HTMLElement>(
        '.ud__select__selector, [role="combobox"], .ant-select, .el-select, .MuiAutocomplete-root, .react-select__control, .semi-select, .arco-select, [class*="cascader" i]'
      ) || element;
      return this.readComboboxDisplayValue(element, trigger);
    }
    return element.value;
  }

  private adaptValueForElement(
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    value: string,
  ): string {
    const picker = element.closest<HTMLElement>('[picker], [data-picker]');
    const pickerType = picker?.getAttribute('picker') || picker?.getAttribute('data-picker') || '';
    return adaptDateValue(value, {
      inputType: pickerType === 'month'
        ? 'month'
        : pickerType === 'date'
          ? 'date'
          : element instanceof HTMLInputElement ? element.type : undefined,
      placeholder: element.getAttribute('placeholder') || '',
      pattern: element.getAttribute('pattern') || '',
      options: element instanceof HTMLSelectElement
        ? Array.from(element.options).map(option => option.text)
        : undefined,
    });
  }

  private fillChoiceField(element: HTMLInputElement, value: string): boolean {
    const choices = getChoiceGroup(element);
    const desired = normalizeComparable(value);
    if (!desired) return false;
    const yes = new Set(['true', 'yes', '1', '是', '同意', '接受', '已勾选']);
    const no = new Set(['false', 'no', '0', '否', '不同意', '不接受', '未勾选']);

    if (element.type === 'checkbox' && choices.length === 1 && (yes.has(desired) || no.has(desired))) {
      const shouldCheck = yes.has(desired);
      if (element.checked !== shouldCheck) {
        element.click();
        if (element.checked !== shouldCheck) {
          element.checked = shouldCheck;
          this.triggerEvents(element);
        }
      }
      return element.checked === shouldCheck;
    }

    const desiredParts = value.split(/[,，、/|;；\n]+/).map(normalizeComparable).filter(Boolean);
    const matches = (choice: HTMLInputElement): boolean => {
      return desiredParts.some(part => doesChoiceMatch(choice.value, getChoiceLabel(choice), part));
    };
    const targets = choices.filter(matches);
    if (!targets.length) return false;

    if (element.type === 'radio') {
      const target = targets[0];
      this.capturePreviousValue(target);
      if (!target.checked) target.click();
      if (!target.checked) {
        target.checked = true;
        this.triggerEvents(target);
      }
      return target.checked;
    }

    let changed = false;
    for (const choice of choices) {
      const shouldCheck = targets.includes(choice);
      if (choice.checked === shouldCheck) continue;
      this.capturePreviousValue(choice);
      choice.click();
      if (choice.checked !== shouldCheck) {
        choice.checked = shouldCheck;
        this.triggerEvents(choice);
      }
      changed = true;
    }
    return changed || targets.every(choice => choice.checked);
  }

  private async fillGenericCombobox(element: HTMLInputElement, value: string): Promise<boolean> {
    const trigger = element.closest<HTMLElement>(
      '.ud__select__selector, [role="combobox"], .ant-select, .el-select, .MuiAutocomplete-root, .react-select__control, .ant-picker, .el-date-editor, .arco-picker, .semi-datepicker, [data-picker]'
    ) || element;
    const isMultiple = Boolean(element.getAttribute('aria-multiselectable') === 'true'
      || trigger.getAttribute('aria-multiselectable') === 'true'
      || trigger.closest('.ant-select-multiple, .el-select--multiple, [class*="is-multiple"], [data-multiple="true"]'));
    const isCascader = Boolean(trigger.closest(
      '.ant-cascader, .el-cascader, .arco-cascader, .semi-cascader, [class*="cascader" i]'
    ));
    const requestedValues = isMultiple
      ? splitMultiDropdownValue(value)
      : isCascader ? splitCascaderValue(value) : [value];

    for (const requestedValue of requestedValues) {
      if (!await this.selectComboboxOption(element, trigger, requestedValue)) return false;
    }

    const selected = this.readComboboxDisplayValue(element, trigger);
    if (isMultiple || isCascader) {
      return requestedValues.every(requested => (
        dropdownValueMatches(selected, requested)
        || normalizeDropdownText(selected).includes(normalizeDropdownText(requested))
      ));
    }
    return dropdownValueMatches(selected, value)
      || requestedValues.some(requested => dropdownValueMatches(selected, requested));
  }

  private async selectComboboxOption(
    element: HTMLInputElement,
    trigger: HTMLElement,
    value: string,
  ): Promise<boolean> {
    const visibleBeforeOpen = new Set(this.getAllVisibleDropdownOptions(element));
    trigger.scrollIntoView({ block: 'center', inline: 'nearest' });
    element.focus();

    const expanded = element.getAttribute('aria-expanded') === 'true'
      || trigger.getAttribute('aria-expanded') === 'true';
    if (!expanded || this.collectDropdownCandidates(element, visibleBeforeOpen).length === 0) {
      trigger.click();
    }

    await this.waitFor(
      () => this.collectDropdownCandidates(element, visibleBeforeOpen).length > 0,
      550,
    );
    let candidates = this.collectDropdownCandidates(element, visibleBeforeOpen);
    let target = this.findDropdownCandidate(value, candidates);

    if (!target && this.isSearchableCombobox(element, trigger)) {
      this.setComboboxSearchValue(element, value);
      await this.waitFor(() => {
        candidates = this.collectDropdownCandidates(element, visibleBeforeOpen);
        return Boolean(this.findDropdownCandidate(value, candidates));
      }, 550);
      target = this.findDropdownCandidate(value, candidates);
    }

    if (!target) {
      target = await this.findVirtualizedDropdownCandidate(element, visibleBeforeOpen, value);
    }
    if (!target) {
      this.closeDropdown(element);
      return false;
    }

    const targetText = this.getDropdownOptionText(target);
    this.activateDropdownOption(target);
    let committed = await this.waitFor(
      () => this.isDropdownSelectionCommitted(element, trigger, target, targetText, value),
      450,
    );
    if (!committed && target.closest('.ud__select__dropdown')) {
      this.activateReactOptionFallback(target);
      committed = await this.waitFor(
        () => this.isDropdownSelectionCommitted(element, trigger, target, targetText, value),
        250,
      );
    }
    return committed || this.isDropdownSelectionCommitted(element, trigger, target, targetText, value);
  }

  private collectDropdownCandidates(
    element: HTMLInputElement,
    visibleBeforeOpen: Set<HTMLElement>,
  ): HTMLElement[] {
    const root = element.getRootNode() as Document | ShadowRoot;
    const controlledId = element.getAttribute('aria-controls') || element.getAttribute('aria-owns');
    const controlled = controlledId ? root.getElementById(controlledId) : null;
    if (controlled) {
      const controlledOptions = this.getVisibleOptionsWithin(controlled);
      if (controlledOptions.length > 0) return controlledOptions;
    }

    const popupSelector = [
      '[role="listbox"]', '[role="tree"]',
      '.ud__select__dropdown:not(.ud__select__dropdown-hidden)',
      '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
      '.ant-cascader-menus', '.el-select-dropdown', '.el-cascader__dropdown',
      '.MuiAutocomplete-popper', '.react-select__menu', '.semi-select-dropdown',
      '.arco-select-popup', '.arco-cascader-popup',
    ].join(',');
    const popups = Array.from(root.querySelectorAll<HTMLElement>(popupSelector))
      .filter(popup => this.isElementVisible(popup));
    const popupOptions = popups.reverse().map(popup => this.getVisibleOptionsWithin(popup));
    for (const options of popupOptions) {
      const newlyVisible = options.filter(option => !visibleBeforeOpen.has(option));
      if (newlyVisible.length > 0) return newlyVisible;
    }
    for (const options of popupOptions) {
      if (options.length > 0) return options;
    }

    // Some home-grown widgets append bare role=option nodes without a listbox.
    // Only accept nodes that became visible after opening the current control.
    return this.getAllVisibleDropdownOptions(element)
      .filter(option => !visibleBeforeOpen.has(option));
  }

  private getAllVisibleDropdownOptions(element: HTMLInputElement): HTMLElement[] {
    const root = element.getRootNode() as Document | ShadowRoot;
    return Array.from(root.querySelectorAll<HTMLElement>([
      '[role="option"]', '[role="treeitem"]',
      '.ud__select__list__item', '.ant-select-item-option',
      '.ant-cascader-menu-item', '.el-select-dropdown__item', '.el-cascader-node',
      '.MuiAutocomplete-option', '.react-select__option', '.semi-select-option',
      '.arco-select-option', '.arco-cascader-option',
    ].join(','))).filter(option => (
      this.isElementVisible(option)
      && option.getAttribute('aria-disabled') !== 'true'
      && !option.matches('[disabled], .is-disabled, .ant-select-item-option-disabled')
    ));
  }

  private getVisibleOptionsWithin(container: Element): HTMLElement[] {
    const selector = [
      '[role="option"]', '[role="treeitem"]',
      '.ud__select__list__item', '.ant-select-item-option',
      '.ant-cascader-menu-item', '.el-select-dropdown__item', '.el-cascader-node',
      '.MuiAutocomplete-option', '.react-select__option', '.semi-select-option',
      '.arco-select-option', '.arco-cascader-option',
    ].join(',');
    return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(option => (
      this.isElementVisible(option)
      && option.getAttribute('aria-disabled') !== 'true'
      && !option.matches('[disabled], .is-disabled, .ant-select-item-option-disabled')
    ));
  }

  private isElementVisible(element: HTMLElement): boolean {
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== 'none'
      && style.visibility !== 'hidden'
      && style.opacity !== '0'
      && rect.width > 0
      && rect.height > 0;
  }

  private getDropdownOptionText(option: HTMLElement): string {
    return (option.getAttribute('aria-label')
      || option.getAttribute('title')
      || option.textContent
      || '').replace(/\s+/g, ' ').trim();
  }

  private findDropdownCandidate(value: string, candidates: HTMLElement[]): HTMLElement | null {
    const texts = candidates.map(candidate => this.getDropdownOptionText(candidate));
    const dateIndex = findDateOptionIndex(value, texts);
    const index = dateIndex >= 0 ? dateIndex : findBestDropdownOptionIndex(value, texts);
    return index >= 0 ? candidates[index] : null;
  }

  private isSearchableCombobox(element: HTMLInputElement, trigger: HTMLElement): boolean {
    if (element.readOnly || element.disabled) return false;
    if (trigger.closest('.ant-picker, .el-date-editor, .arco-picker, .semi-datepicker, [data-picker]')) {
      return false;
    }
    return ['list', 'both'].includes(element.getAttribute('aria-autocomplete') || '')
      || Boolean(trigger.closest(
        '.ant-select-show-search, .el-select, .MuiAutocomplete-root, .react-select__control, .semi-select, .arco-select'
      ));
  }

  private setComboboxSearchValue(element: HTMLInputElement, value: string): void {
    const oldValue = element.value;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
    (element as HTMLInputElement & {
      _valueTracker?: { setValue: (trackedValue: string) => void };
    })._valueTracker?.setValue(oldValue);
    element.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertText',
      data: value,
    }));
    element.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
  }

  private async findVirtualizedDropdownCandidate(
    element: HTMLInputElement,
    visibleBeforeOpen: Set<HTMLElement>,
    value: string,
  ): Promise<HTMLElement | null> {
    let candidates = this.collectDropdownCandidates(element, visibleBeforeOpen);
    const first = candidates[0];
    const scrollContainer = first?.closest<HTMLElement>(
      '.rc-virtual-list-holder, .el-scrollbar__wrap, .ant-select-dropdown, [role="listbox"], [role="tree"]'
    );
    if (!scrollContainer || scrollContainer.scrollHeight <= scrollContainer.clientHeight) return null;

    const originalScrollTop = scrollContainer.scrollTop;
    for (let attempt = 0; attempt < 10; attempt++) {
      const nextTop = Math.min(
        scrollContainer.scrollHeight - scrollContainer.clientHeight,
        scrollContainer.scrollTop + Math.max(80, scrollContainer.clientHeight * 0.8),
      );
      if (nextTop <= scrollContainer.scrollTop) break;
      scrollContainer.scrollTop = nextTop;
      scrollContainer.dispatchEvent(new Event('scroll', { bubbles: true }));
      await this.wait(35);
      candidates = this.collectDropdownCandidates(element, visibleBeforeOpen);
      const target = this.findDropdownCandidate(value, candidates);
      if (target) return target;
    }
    scrollContainer.scrollTop = originalScrollTop;
    scrollContainer.dispatchEvent(new Event('scroll', { bubbles: true }));
    return null;
  }

  private activateDropdownOption(target: HTMLElement): void {
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
    target.click();
  }

  // Older ByteDance components occasionally ignore synthetic DOM clicks and keep
  // the actual handler on a React private prop. Invoke it only after read-back has
  // proved the normal click did not commit, avoiding a duplicate toggle.
  private activateReactOptionFallback(target: HTMLElement): void {
    const reactKey = Object.keys(target).find(
      key => key.startsWith('__reactEventHandlers$') || key.startsWith('__reactProps$')
    );
    const handlers = reactKey ? (target as any)[reactKey] : null;
    if (typeof handlers?.onClick !== 'function') return;
    handlers.onClick({
      target,
      currentTarget: target,
      type: 'click',
      nativeEvent: new MouseEvent('click'),
      bubbles: true,
      cancelable: true,
      preventDefault: () => {},
      stopPropagation: () => {},
      isDefaultPrevented: () => false,
      isPropagationStopped: () => false,
      persist: () => {},
    });
  }

  private readComboboxDisplayValue(element: HTMLInputElement, trigger: HTMLElement): string {
    const container = trigger.closest<HTMLElement>(
      '[data-form-field-id], [data-form-field-name], [data-form-field-i18n-name], .ud__select, .ant-select, .el-select, .MuiAutocomplete-root, .react-select__control, .semi-select, .arco-select, [class*="cascader" i]'
    ) || trigger;
    const displayed = Array.from(container.querySelectorAll<HTMLElement>([
      '.ud__select__selector__selectItem', '.ant-select-selection-item',
      '.ant-select-selection-item-content', '.el-select__selected-item',
      '.el-tag__content', '.MuiAutocomplete-tag .MuiChip-label',
      '.react-select__multi-value__label', '.semi-select-selection-text',
      '.arco-select-view-value', '[aria-selected="true"]',
    ].join(','))).map(item => (item.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    return Array.from(new Set(displayed)).join('、') || element.value.trim();
  }

  private isDropdownSelectionCommitted(
    element: HTMLInputElement,
    trigger: HTMLElement,
    target: HTMLElement,
    targetText: string,
    requestedValue: string,
  ): boolean {
    const selected = this.readComboboxDisplayValue(element, trigger);
    return target.getAttribute('aria-selected') === 'true'
      || target.matches('.is-selected, .ant-select-item-option-selected')
      || dropdownValueMatches(selected, targetText)
      || dropdownValueMatches(selected, requestedValue);
  }

  private closeDropdown(element: HTMLInputElement): void {
    element.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      bubbles: true,
      cancelable: true,
    }));
  }

  // 填充下拉框
  private fillSelectField(element: HTMLSelectElement, value: string): boolean {
    const optionTexts = Array.from(element.options).map(option => option.text.trim());
    const optionValues = Array.from(element.options).map(option => option.value.trim());
    const dateIndex = findDateOptionIndex(value, optionTexts);
    const dateValueIndex = dateIndex >= 0 ? dateIndex : findDateOptionIndex(value, optionValues);
    const textIndex = findBestDropdownOptionIndex(value, optionTexts);
    const valueIndex = findBestDropdownOptionIndex(value, optionValues);
    const selectedIndex = dateValueIndex >= 0
      ? dateValueIndex
      : textIndex >= 0 ? textIndex : valueIndex;
    if (selectedIndex < 0 || element.options[selectedIndex]?.disabled) return false;

    element.selectedIndex = selectedIndex;
    this.triggerEvents(element);
    return true;
  }

  // 填充输入框
  private fillInputField(
    element: HTMLInputElement | HTMLTextAreaElement,
    value: string
  ): void {
    const oldValue = element.value;

    // 使用原生 setter 设置值（兼容 React）
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )?.set;

    const nativeTextAreaValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value'
    )?.set;

    if (element.tagName === 'INPUT' && nativeInputValueSetter) {
      nativeInputValueSetter.call(element, value);
    } else if (element.tagName === 'TEXTAREA' && nativeTextAreaValueSetter) {
      nativeTextAreaValueSetter.call(element, value);
    } else {
      element.value = value;
    }

    // React 受控输入会用 _valueTracker 判断值是否变化。
    // 先把 tracker 保持为旧值，再触发事件，React 才会接受新值。
    const trackedElement = element as HTMLInputElement & {
      _valueTracker?: { setValue: (value: string) => void };
      [key: string]: any;
    };
    trackedElement._valueTracker?.setValue(oldValue);

    // 触发所有相关事件
    this.triggerEvents(element);
  }

  // 触发表单事件（兼容 React/Vue/Angular）
  private triggerEvents(element: HTMLElement): void {
    const inputEvent = new Event('input', { bubbles: true, cancelable: true });
    element.dispatchEvent(inputEvent);
    this.triggerReactChange(element, inputEvent);

    const events = [
      new Event('change', { bubbles: true, cancelable: true }),
      new Event('blur', { bubbles: true, cancelable: true }),
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true }),
      new KeyboardEvent('keyup', { bubbles: true, cancelable: true })
    ];

    events.forEach((event) => {
      element.dispatchEvent(event);
    });
  }

  private triggerReactChange(element: HTMLElement, nativeEvent: Event): void {
    const reactKey = Object.keys(element).find(
      key => key.startsWith('__reactEventHandlers$') || key.startsWith('__reactProps$')
    );
    const handlers = reactKey ? (element as any)[reactKey] : null;

    if (typeof handlers?.onChange !== 'function') return;

    handlers.onChange({
      target: element,
      currentTarget: element,
      type: 'change',
      nativeEvent,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      isDefaultPrevented: () => false,
      isPropagationStopped: () => false,
      persist: () => {},
    });
  }

  // 上传简历文件
  async uploadResume(
    fileInput: HTMLInputElement,
    fileData: string,
    fileName: string
  ): Promise<void> {
    try {
      // 将 base64 转换为 Blob
      const blob = this.base64ToBlob(fileData);

      // 创建 File 对象
      const file = new File([blob], fileName, { type: blob.type });

      // 创建 DataTransfer 对象
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);

      // 设置文件
      fileInput.files = dataTransfer.files;

      // 触发 change 事件
      this.triggerEvents(fileInput);

      console.log(`Resume uploaded: ${fileName}`);
    } catch (error) {
      console.error('Failed to upload resume:', error);
      throw error;
    }
  }

  // 将 base64 转换为 Blob
  private base64ToBlob(base64Data: string): Blob {
    // 提取 MIME 类型和数据
    const parts = base64Data.split(',');
    const mimeMatch = parts[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
    const base64String = parts[1] || parts[0];

    // 解码 base64
    const binaryString = atob(base64String);
    const bytes = new Uint8Array(binaryString.length);

    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }

    return new Blob([bytes], { type: mime });
  }
}

function readProfilePath(profile: UserProfile, path: string): unknown {
  const segments = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let current: unknown = profile;
  for (const segment of segments) {
    if (!current || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}
