import { captureAliEducation } from './aliEducationUndo';
import { rowInputs, trackAddedRow } from './addedRows';
import { campusPair, fillCampusPeriod, isPresent, normalizedPeriod, presentCheckbox } from './campusDates';
import { monthPair, clearPicker, ongoingMonthVisible } from './monthRange';
import { addControls, findLogicalFormBlock, findSectionModule, getDateRangeSide, isMihoyoAddButton, type FormSection } from './formSections';
import { clearMihoyoPeriod, fillMihoyoPeriod, isMihoyoResume, mihoyoPair, mihoyoPresent } from './mihoyoDates';
import {
  canFillMihoyoWechat, clearMihoyoWechatType, isMihoyoDegree, mihoyoField, mihoyoIM,
  mihoyoSelfDescription, selectMihoyoDegree, selectMihoyoStudyForm, selectMihoyoWechat,
} from './mihoyoResume';
import type { DetectedField, FillPreviewItem, LearnedFieldValue, ResumeInfo, UserProfile } from '../shared/types';
import { canSelectResume, resumeMimeType } from './resumeUpload';
import { FieldType } from '../shared/types';
import { usesResumeSnapshot } from '../shared/resumes';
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
  fusionSelection,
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
  incompleteRange?: boolean;
}

const EDUCATION_FIELD_TYPES = new Set<FieldType>([
  FieldType.SCHOOL,
  FieldType.SCHOOL_ADDRESS,
  FieldType.COLLEGE,
  FieldType.EDUCATION_TYPE,
  FieldType.MAJOR,
  FieldType.MAJOR_CATEGORY,
  FieldType.DEGREE,
  FieldType.ACADEMIC_DEGREE,
  FieldType.GPA,
  FieldType.RANKING,
  FieldType.EDUCATION_START_DATE,
  FieldType.GRADUATION_DATE,
]);

const EXPERIENCE_FIELD_TYPES = new Set<FieldType>([
  FieldType.COMPANY,
  FieldType.INDUSTRY,
  FieldType.WORK_LOCATION,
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

type UndoValue = string | boolean | number | File | null;
const profileOnly = new Set([
  FieldType.LAST_NAME_PINYIN, FieldType.FIRST_NAME_PINYIN, FieldType.NICKNAME, FieldType.HOMETOWN,
  FieldType.HOMEPAGE, FieldType.PORTFOLIO_URL, FieldType.SCHOOL_ADDRESS, FieldType.INDUSTRY, FieldType.WORK_LOCATION,
]);

function webLink(value?: string) {
  const link = value?.trim();
  if (!link || !/^https?:\/\/[^\s]+$/i.test(link) || !URL.canParse(link)) return null;
  const url = new URL(link);
  return url.username || url.password ? null : link;
}
type RepeatedSection = Exclude<FormSection, 'personal'>;

// 先给已有公司占位，再把剩余经历放到空行。明确的简称和全称均可匹配。
export function companyOrder(existing: string[], companies: string[]): number[] {
  const parts = (company: string) => company.split(/[()（）]/).map(normalizeComparable).filter(Boolean);
  const keys = companies.map(parts);
  const used = new Set<number>();
  const result = existing.map(value => {
    const current = normalizeComparable(value);
    if (!current) return -1;
    const matches = keys.flatMap(([name, ...aliases], i) =>
      name && (name === current || parts(value).includes(name)
        || aliases.some(alias => alias.length >= 2 && !/^(集团|中国|北京|上海|深圳|实习|总部)$/.test(alias)
          && (alias === current || current.includes(alias) && /公司$/.test(current)))) ? [i] : []);
    if (matches.length !== 1 || used.has(matches[0])) return -1;
    used.add(matches[0]);
    return matches[0];
  });
  // 公司只有简称、拼写不一致时，不能把未知公司的描述写进已有行。
  const remaining = companies.map((_, i) => i).filter(i => !used.has(i));
  for (let i = 0; i < existing.length; i++) {
    if (result[i] >= 0) continue;
    if (existing[i]) {
      const current = normalizeComparable(existing[i]);
      // 全称仅一字不同，只占用名额，不向已有行写入任何字段。
      const close = remaining.filter(index => {
        const name = keys[index][0];
        return name && current.length >= 10 && name.length === current.length
          && current.startsWith(name.slice(0, 5)) && [...name].filter((c, j) => c !== current[j]).length === 1;
      });
      if (close.length === 1) remaining.splice(remaining.indexOf(close[0]), 1);
      else return result;
    }
  }
  for (let i = 0; i < existing.length; i++) if (!existing[i]) result[i] = remaining.shift() ?? -1;
  return result.concat(remaining);
}

export class FormFiller {
  private blankEducation?: ReturnType<typeof captureAliEducation>;
  private addedRows: Array<NonNullable<ReturnType<typeof trackAddedRow>>> = [];
  remainingRows = 0;
  remainingFields = 0;
  remainingValidation = 0;
  readonly retainedRowReasons = new Set<string>();
  private initiallyValid = new Set<FormControl>();
  private previousValues = new Map<FormControl, { before: UndoValue; after: UndoValue }>();
  private currentFillId = Date.now();
  lastFillId = 0;
  changeCount = 0;
  private written = new Set<FormControl>();
  private failures = new Map<Element, FillFailure>();

  beginFillSession(fillId = Date.now()): void {
    // 等第一次真实改动再替换撤销记录，重复点击或取消选区都不丢失上次操作。
    this.currentFillId = fillId;
    this.changeCount = 0;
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

  // 本地缺少对应教育资料时留给人工复核，不能让整页 AI 再从其他学历猜值。
  canAutoFillField(element: FormControl): boolean {
    const failure = this.failures.get(element);
    return !failure || (!failure.incompleteRange && (!EDUCATION_FIELD_TYPES.has(failure.fieldType as FieldType) || Boolean(failure.attemptedValue)));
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
    if (/^(?:education|experience|projects)\[/.test(entry.profilePath)) return typeof resolved === 'string' ? resolved : '';
    if (usesResumeSnapshot(profile) && /^(?:personal\.selfEvaluation$|skills(?:$|\[))/.test(entry.profilePath)) {
      return typeof resolved === 'string' ? resolved : '';
    }
    return typeof resolved === 'string' && resolved.trim() ? resolved : entry.value;
  }

  private beginChange() {
    if (!this.changeCount) {
      this.previousValues.clear();
      this.initiallyValid.clear();
      this.addedRows.forEach(row => row.dispose());
      this.addedRows = [];
      this.remainingRows = 0;
      this.lastFillId = this.currentFillId;
    }
    this.changeCount++;
  }

  private rememberChange(element: FormControl, before: UndoValue, after: UndoValue): void {
    if (before === after) return;
    this.beginChange();
    const previous = this.previousValues.get(element);
    this.previousValues.set(element, { before: previous ? previous.before : before, after });
  }

  async undoLastFill(fillId = this.lastFillId): Promise<number> {
    // 同一页的其他 frame 可能只参与了更早的填写，不能一起撤销。
    this.retainedRowReasons.clear();
    this.remainingFields = 0;
    this.remainingValidation = 0;
    if (fillId < this.lastFillId) return 0;
    if (fillId !== this.lastFillId) {
      this.previousValues.clear();
      this.addedRows.forEach(row => row.dispose());
      this.addedRows = [];
      this.remainingRows = 0;
    }
    const placeholder = this.blankEducation;
    this.blankEducation = undefined;
    this.lastFillId = 0;
    const restored = new Set<FormControl>();
    const unchanged = (input: FormControl) => {
      const change = this.previousValues.get(input);
      return !!change && this.readUndoValue(input) === change.after;
    };
    // 米哈游新增行的必填项清空就会报错。先撤回整行，无法证明归属时整行保留。
    const protectedRows = new Set<FormControl>();
    if (isMihoyoResume()) {
      for (const row of this.addedRows) row.inputs.forEach(input => protectedRows.add(input));
      await this.undoAddedRows(unchanged, restored);
    }
    // 起始月与“至今”由不同控件承载。曾被手改任一端时整对保留。
    const handledDates = new Set<FormControl>();
    for (const [element, { before, after }] of Array.from(this.previousValues.entries()).reverse()) {
      if (protectedRows.has(element) || handledDates.has(element)) continue;
      const months = element.isConnected && mihoyoPair(element);
      if (months) {
        const box = mihoyoPresent(months);
        const controls = box ? [...months, box] : months;
        controls.forEach(input => handledDates.add(input));
        if (controls.every(input => !this.previousValues.get(input)?.before)
          && await clearMihoyoPeriod(months, unchanged)) {
          for (const input of controls) if (this.previousValues.has(input)) restored.add(input);
        }
        continue;
      }
      if (element instanceof HTMLInputElement && before === '' && element.isConnected) {
        const pair = campusPair(element);
        const box = pair && pair[0] === element && presentCheckbox(pair);
        if (pair && box && this.previousValues.get(box)?.before === false) {
          handledDates.add(box);
          if (!unchanged(element) || !unchanged(box) || !box.checked || pair[1].value) continue;
          box.click();
          await this.wait(80);
          if (!box.checked) restored.add(box);
          if (unchanged(element) && !box.checked && !pair[1].value && monthPair(element)) {
            await clearPicker(element);
          }
          if (!this.readUndoValue(element)) restored.add(element);
          continue;
        }
      }
      // 只撤销插件仍然保有的改动，不覆盖用户后续的手动修正或另选的文件。
      if (!element.isConnected || this.readUndoValue(element) !== after) continue;
      const im = mihoyoIM(element);
      if (im && element === im.kind) {
        if (before === '' && after === '微信' && await clearMihoyoWechatType(im.kind)) restored.add(element);
        continue;
      }
      if (isMihoyoResume() && element.id === 'resumeInfo_imList'
        && (!im || getLogicalControlValue(im.kind) !== '微信')) continue;
      if (element instanceof HTMLInputElement && before === '' && monthPair(element)) {
        const pair = monthPair(element)!;
        if (pair.every(input => this.previousValues.get(input)?.before === ''
          && this.readUndoValue(input) === this.previousValues.get(input)?.after)) {
          await clearPicker(element);
          for (const input of pair) if (this.previousValues.has(input) && !this.readUndoValue(input)) restored.add(input);
        }
        continue;
      }
      if (element instanceof HTMLInputElement && before === null && element.type === 'file') {
        if (element.files?.length !== 1) continue;
        element.value = '';
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (element instanceof HTMLInputElement && typeof before === 'boolean') {
        if (element.type === 'checkbox') element.click();
        else {
          element.checked = before;
          this.triggerEvents(element);
        }
      } else if (element instanceof HTMLSelectElement && typeof before === 'number') {
        element.selectedIndex = before;
        this.triggerEvents(element);
      } else if (typeof before === 'string' && !(element instanceof HTMLSelectElement)) {
        if (!before && element instanceof HTMLInputElement && fusionSelection(element) !== undefined) {
          await clearPicker(element);
        } else if (before && element instanceof HTMLInputElement && element.getAttribute('role') === 'combobox') {
          await this.fillGenericCombobox(element, before);
        } else {
          this.fillInputField(element, before);
        }
      }
      if (this.readUndoValue(element) !== before) continue;
      restored.add(element);
    }
    await this.undoAddedRows(unchanged, restored);
    if (placeholder) {
      try {
        const { degree } = placeholder;
        if (!this.remainingRows && this.previousValues.get(degree)?.before === '' && unchanged(degree)) {
          const result = await placeholder.restore(unchanged);
          if (result === 'restored') restored.add(degree);
          if (result === 'extra') this.remainingRows++;
        }
      } finally {
        placeholder.dispose();
      }
    }
    // 受控表单有时会在下一次渲染时把清空的值写回来，按最终可见结果计数。
    if (this.previousValues.size) await this.wait(100);
    this.remainingFields = 0;
    for (const [input, { before, after }] of this.previousValues) {
      if (!input.isConnected) continue;
      const value = this.readUndoValue(input);
      if (value !== before) restored.delete(input);
      if (before !== after && value === after) this.remainingFields++;
      if (value === before && this.initiallyValid.has(input) && input.closest('.ant-form-item-has-error')) {
        this.remainingValidation++;
      }
    }
    this.initiallyValid.clear();
    this.previousValues.clear();
    this.addedRows = [];
    return restored.size;
  }

  private async undoAddedRows(unchanged: (input: FormControl) => boolean, restored: Set<FormControl>) {
    for (const row of this.addedRows.splice(0).reverse()) {
      if (row.gone()) {
        row.dispose();
        continue;
      }
      const label = row.section === 'education' ? '教育经历' : '实习经历';
      let owned: FormControl[];
      try {
        // 联动期间仅等待原按钮重新可用。点击前重查整行，绝不再次点击或改用其他按钮。
        if (row.section && row.removalBlocker(unchanged) === '删除按钮暂不可用') {
          await this.waitFor(() => row.removalBlocker(unchanged) !== '删除按钮暂不可用', 480);
        }
        owned = row.inputs.filter(unchanged);
        if (!row.remove(unchanged)) {
          if (row.section) this.retainedRowReasons.add(label + '，' + (row.removalBlocker(unchanged) || '无法确认新增记录'));
          continue;
        }
        await row.confirmRemoval(unchanged);
      } finally {
        row.dispose();
      }
      if (await this.waitFor(row.gone, 800)) {
        this.remainingRows--;
        owned.forEach(input => restored.add(input));
      } else if (row.section) {
        this.retainedRowReasons.add(label + '，网页未移除该记录');
      }
    }
  }
  // 字节等网申页面常见模式：经历条目需要先点击“添加”才会出现空白行
  async prepareDynamicSections(profile: UserProfile): Promise<void> {
    const placeholder = profile.education.length && captureAliEducation();
    if (placeholder) {
      this.blankEducation?.dispose();
      this.blankEducation = placeholder;
    }
    for (const section of ['education', 'experience', 'projects'] as const) {
      const target = this.getDynamicSection(section, profile);
      if (target) await this.ensureRows(section, target.module, target.names.length, 'internship' in target && target.internship);
    }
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
    const rows = this.getRepeatedSectionIndexes(fields);
    const educationIndexes = this.getEducationIndexes(fields, rows, profile);
    const companies = fields.filter(field => field.fieldType === FieldType.COMPANY);
    const order = companyOrder(companies.map(field => getLogicalControlValue(field.element)), profile.experience.map(job => job.company));
    const jobs = new Map(companies.map((field, index) => [rows.get(field), order[index]]));
    const companyFields = new Map(companies.map(field => [rows.get(field), field.element]));
    const plan = fields.flatMap(field => {
      const { element } = field;
      const type = field.fieldType as FieldType;
      if (!element.isConnected || getLogicalControlValue(element)) return [];
      const row = rows.get(field);
      const education = educationIndexes.get(field);
      const experience = EXPERIENCE_FIELD_TYPES.has(type) ? jobs.get(row) ?? row : undefined;
      const project = PROJECT_FIELD_TYPES.has(type) ? row : undefined;
      if (experience !== undefined && experience >= profile.experience.length) return [];
      if (project !== undefined && project >= profile.projects.length) return [];
      const entry = learnedValues[this.getFieldSignature(element)];
      const learnedRow = entry?.profilePath?.match(/^(education|experience|projects)\[(\d+)\]/);
      const rowIndex = learnedRow?.[1] === 'education' ? education
        : learnedRow?.[1] === 'experience' ? experience : project;
      // 重复行、技能和评价按当前简历填写，不能沿用另一版相同行号记住的答案。
      const useSnapshot = usesResumeSnapshot(profile) && (education !== undefined || experience !== undefined || project !== undefined
        || type === FieldType.SELF_EVALUATION || type === FieldType.SKILLS);
      const imAccount = isMihoyoResume() && element.id === 'resumeInfo_imList';
      const localDescription = type === FieldType.SELF_EVALUATION && isMihoyoResume();
      const learned = imAccount || localDescription || useSnapshot || profileOnly.has(type) || (learnedRow && Number(learnedRow[2]) !== rowIndex)
        ? '' : this.getLearnedValue(entry, profile);
      let value = education === -1 || experience === -1 || (imAccount && !canFillMihoyoWechat(element)) ? null
        : learned || this.getValueForField(type, profile, education, experience, project);
      let inferredFrom: { element: FormControl; company: string } | undefined;
      if (!value && type === FieldType.INDUSTRY && isMihoyoResume() && experience !== undefined) {
        const anchor = companyFields.get(row);
        const company = profile.experience[experience]?.company?.trim();
        if (anchor && company && /^(快手|小红书)$/.test(company)) {
          // 经历匹配可以接受简称；行业推断须由该行的实际公司名精确印证。
          const current = getLogicalControlValue(anchor);
          if (!current || current === company) {
            inferredFrom = { element: anchor, company };
            value = '互联网';
          }
        }
      }
      if (!value && localDescription) {
        const description = mihoyoSelfDescription(profile);
        if (description && 'maxLength' in element && (element.maxLength < 0 || description.length <= element.maxLength)) {
          value = description;
        }
      }
      if (type === FieldType.GPA && /[／/].*满分/.test(element.getAttribute('placeholder') || '')
        && !value?.includes('/')) return [];
      return [{ element, fieldType: type, value, side: getDateRangeSide(element), incompleteRange: false, inferredFrom }];
    });
    // 日期必须来自同一行。已填一端的受控区间不能通过覆盖两端来补齐。
    for (const entry of plan) {
      const pair = mihoyoPair(entry.element) || campusPair(entry.element);
      if (!pair) continue;
      const [start, end] = pair.map(input => plan.find(item => item.element === input));
      const period = normalizedPeriod(start?.value || '', end?.value || '');
      if (period && start && end) {
        [start.value, end.value] = period;
        continue;
      }
      entry.value = null;
      entry.incompleteRange = true;
    }
    return plan;
  }

  async fillForm(
    fields: DetectedField[],
    profile: UserProfile,
    learnedValues: Record<string, LearnedFieldValue> = {},
    skip?: Set<FormControl>,
  ): Promise<void> {
    const plan = this.buildFillPlan(fields, profile, learnedValues);
    // 范围控件先填结束端，避免触发“开始时间不能晚于结束时间”校验。
    plan.sort((a, b) => Number(!!a.inferredFrom) - Number(!!b.inferredFrom) || Number(b.side === 'end') - Number(a.side === 'end'));
    const handled = new Set<FormControl>();
    const pendingMonths: Array<{ pair: HTMLInputElement[]; box: HTMLInputElement; start: string }> = [];
    for (const { element, fieldType, value, incompleteRange, inferredFrom } of plan) {
      if (handled.has(element)) continue;
      if (skip?.has(element) || !element.isConnected || getLogicalControlValue(element)) continue;
      try {
        if (inferredFrom && (!inferredFrom.element.isConnected || getLogicalControlValue(inferredFrom.element) !== inferredFrom.company)) {
          this.recordFailure(element, '', fieldType);
          continue;
        }
        if (incompleteRange) {
          this.recordFailure(element, '', fieldType, '', true);
          continue;
        }
        const miPair = mihoyoPair(element);
        const pair = miPair || campusPair(element);
        if (pair) {
          const entries = pair.map(input => plan.find(item => item.element === input));
          if (entries.every(entry => entry?.value && !skip?.has(entry.element))
            && pair.every(input => !input.value && !input.disabled && input.isConnected)) {
            pair.forEach(input => handled.add(input));
            const values = entries.map(entry => entry!.value!);
            const box = isPresent(values[1]) && location.hostname !== 'jobs.bytedance.com'
              ? miPair ? mihoyoPresent(pair) : presentCheckbox(pair) : undefined;
            const before = box?.checked;
            let ok = false;
            try {
              ok = miPair ? await fillMihoyoPeriod(pair, values, box) : await fillCampusPeriod(pair, values, box);
            } finally {
              if (box && before !== undefined) this.rememberChange(box, before, box.checked);
              if (!ok && box && before === false && box.checked && monthPair(pair[0])) {
                pendingMonths.push({ pair, box, start: values[0] });
              }
              pair.forEach((input, i) => {
                this.rememberChange(input, '', this.readUndoValue(input));
                if (ok) this.recordSuccess(i === 1 && box ? box : input);
                else this.recordFailure(input, values[i], entries[i]!.fieldType);
              });
            }
          } else this.recordFailure(element, value || '', fieldType);
          continue;
        }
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
    // 某些双月历直到下个字段获得焦点才关闭。只复核本次写入的值，不重复点击。
    for (const { pair, box, start } of pendingMonths) {
      if (ongoingMonthVisible(pair, box, start)) {
        this.recordSuccess(pair[0]);
        this.recordSuccess(box);
        this.failures.delete(pair[1]);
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
      const label = [FieldType.PROJECT_DESCRIPTION, FieldType.DESCRIPTION, FieldType.PROJECT_START_DATE,
        FieldType.PROJECT_END_DATE, FieldType.EDUCATION_START_DATE, FieldType.GRADUATION_DATE,
        FieldType.START_DATE, FieldType.END_DATE].includes(fieldType) ? getChineseFieldLabel('', fieldType)
        : FieldMatcher.extractIdentifiers(element).labelText
        || element.getAttribute('placeholder') || element.name || element.id || fieldType;
      return [{ fieldType, label, value: this.adaptValueForElement(element, value) }];
    });
  }

  private recordFailure(
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    attemptedValue: string,
    fieldType: string,
    labelOverride = '',
    incompleteRange = false,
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
      incompleteRange,
    });
  }

  private isRadioGroupSatisfied(element: HTMLInputElement): boolean {
    return getChoiceGroup(element).some(choice => choice.checked);
  }

  private countRows(module: HTMLElement, section: RepeatedSection): number {
    return this.rowAnchors(module, section).length;
  }

  private rowAnchors(module: HTMLElement, section: RepeatedSection) {
    const anchor = {
      education: FieldType.SCHOOL,
      experience: FieldType.COMPANY,
      projects: FieldType.PROJECT_NAME,
    }[section];
    return Array.from(module.querySelectorAll<FormControl>(
      'input:not([type="hidden"]), textarea, select',
    )).filter(element => element.getClientRects().length && this.getMatchedFieldType(element) === anchor);
  }

  private findAddButton(module: HTMLElement, section: RepeatedSection) {
    return addControls(module).find(button => {
      if (isMihoyoResume()) return isMihoyoAddButton(button, section);
      const text = button.textContent?.replace(/^[\s\uE000-\uF8FF]+/, '').trim() || '';
      const target = {
        education: /^(?:教育(?:背景|经历|情况|信息)?|学历(?:信息|经历)?|学校)$/,
        experience: /^(?:实习|工作|工作\/实习)(?:经历|经验|信息)?$/,
        projects: /^项目(?:经历|经验|信息)?$/,
      }[section];
      const combined = section === 'experience' && /^添加更多项目经历$/.test(text)
        && /公司或组织名称/.test(module.textContent || '') && /工作描述/.test(module.textContent || '');
      const label = text.replace(/^[+＋]\s*/, '');
      const action = label.match(/^(?:添加|新增)\s*(?:更多)?(.*)$/);
      const safeLabel = action ? !action[1] || target.test(action[1]) || combined
        : /^(?:add|new)(?:\s+(?:another|more))?(?:\s+(?:entry|row))?$/i.test(label)
          || /^(?:add|new)(?:\s+another)?\s+(?:education|experience|project)$/i.test(label)
            && label.toLowerCase().endsWith(section === 'projects' ? 'project' : section);
      return safeLabel
        && !button.closest('a[href], button[type="submit"], button[type="reset"]')
        && !button.matches('input, [disabled], :disabled')
        && (!(button instanceof HTMLButtonElement) || !button.form || button.type === 'button')
        && button.getClientRects().length && button.getAttribute('aria-disabled') !== 'true';
    });
  }

  private findNoExperienceCheckbox(module: HTMLElement) {
    return Array.from(module.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
      .find(box => !box.disabled && (box.checked || box.getAttribute('aria-checked') === 'true')
        && /(?:没有|暂无|无)(?:实习|工作|经历)/.test(this.getCheckboxLabel(box)));
  }

  private getDynamicSection(section: RepeatedSection, profile: UserProfile) {
    if (!profile[section].length) return;
    const internship = section === 'experience' && profile.experience.every(entry => /实习|\bintern\b/i.test(entry.position));
    const module = findSectionModule(section, internship);
    if (!module) return;
    if (section === 'experience') {
      const names = profile.experience.map(item => item.company);
      const existing = this.rowAnchors(module, section).map(getLogicalControlValue);
      const order = companyOrder(existing, names);
      return { module, names: order.map(index => names[index] || ''), internship };
    }
    if (section === 'projects') return { module, names: profile.projects.map(item => item.name) };
    // “当前教育经历”独立于可添加的先前教育，不能再为当前学历添加一行。
    if (/先前教育经历/.test(module.textContent || '') && !/当前教育经历/.test(module.textContent || '')) {
      const parent = module.closest('form') || document.body;
      if (/当前教育经历/.test(parent.textContent || '')) {
        return { module, names: profile.education.slice(1).map(item => item.school) };
      }
    }
    const hint = this.getEnclosingEducationLevel(module);
    const names = profile.education.filter(item => !hint || this.educationLevel(item) === hint).map(item => item.school);
    return names.length ? { module, names } : undefined;
  }

  // 还没渲染的行无法逐字段预览。只列出待展开的资料，确认后才点击页面按钮。
  previewDynamicSections(profile: UserProfile): string[] {
    const additions: string[] = [];
    for (const [section, label] of [
      ['education', '教育经历'],
      ['experience', '工作经历'],
      ['projects', '项目经历'],
    ] as const) {
      const target = this.getDynamicSection(section, profile);
      if (!target) continue;
      const { module, names } = target;
      const none = section === 'experience' && this.findNoExperienceCheckbox(module);
      if (none) additions.push('取消勾选“无实习或工作经历”');
      if (!none && !this.findAddButton(module, section)) continue;
      for (const name of names.slice(this.countRows(module, section))) {
        additions.push(name ? label + ' · ' + name : label);
      }
    }
    return additions;
  }

  private async ensureRows(section: RepeatedSection, initialModule: HTMLElement, target: number, internship = false): Promise<void> {
    let module: HTMLElement | undefined = initialModule;
    if (section === 'experience') {
      const none = this.findNoExperienceCheckbox(module);
      if (none) {
        const checked = none.checked;
        none.click();
        await this.waitFor(() => !none.checked && none.getAttribute('aria-checked') !== 'true', 600);
        this.rememberChange(none, checked, none.checked);
        module = findSectionModule(section, internship);
        if (!module) return;
      }
    }

    for (let attempt = 0; attempt < target; attempt++) {
      const before = this.countRows(module, section);
      if (before >= target) break;
      const add = this.findAddButton(module, section);
      if (!add) break;
      const oldInputs = rowInputs(module);
      add.click();
      // 等待真实行数增加。按钮未生效时停止，避免重试制造大量空行。
      const advanced = await this.waitFor(() => {
        const current = module?.isConnected ? module : findSectionModule(section, internship);
        return Boolean(current && this.countRows(current, section) > before);
      }, 1200);
      if (!advanced && (!isMihoyoResume() || rowInputs(module).length <= oldInputs.length)) break;
      this.beginChange();
      this.remainingRows++;
      const row = trackAddedRow(module, oldInputs);
      if (row) this.addedRows.push(row);
      if (!advanced || (isMihoyoResume() && !row)) break;
      module = findSectionModule(section, internship);
      if (!module) break;
    }
  }

  private getMatchedFieldType(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): FieldType {
    const identifiers = FieldMatcher.extractIdentifiers(element);
    const exact = mihoyoField(element, identifiers);
    if (exact) return exact;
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
        attributeFilter: ['class', 'aria-expanded', 'aria-selected', 'value', 'disabled'],
      });
      const timer = window.setTimeout(() => finish(predicate()), timeoutMs);
    });
  }

  private getEducationIndexes(
    fields: DetectedField[],
    rows: Map<DetectedField, number>,
    profile: UserProfile,
  ): Map<DetectedField, number> {
    // 同一行共享学校、学历和专业。独立的“最高学历”等字段另外按同类字段计数。
    const groups = new Map<number | DetectedField, { members: DetectedField[]; levels: Set<string>; school: string }>();
    for (const field of fields) {
      if (!EDUCATION_FIELD_TYPES.has(field.fieldType as FieldType)) continue;
      const key = rows.get(field) ?? field;
      const group = groups.get(key) ?? { members: [], levels: new Set<string>(), school: '' };
      group.members.push(field);
      const hint = this.getEducationLevelHint(field.element);
      if (hint) group.levels.add(hint);
      const heading = this.getEnclosingEducationLevel(field.element.parentElement);
      if (heading) group.levels.add(heading);
      if (field.fieldType === FieldType.SCHOOL || field.fieldType === FieldType.DEGREE) {
        const value = getLogicalControlValue(field.element);
        const text = value && field.element instanceof HTMLSelectElement
          ? field.element.selectedOptions[0]?.text || value : value;
        if (field.fieldType === FieldType.SCHOOL) {
          group.school = normalizeComparable(text);
        } else {
          const selected = this.classifyEducationLevel(text);
          if (selected) group.levels.add(selected);
        }
      }
      groups.set(key, group);
    }

    const indexes = new Map<DetectedField, number>();
    const records = profile.education.map((item, index) => ({
      index, school: normalizeComparable(item.school), level: this.educationLevel(item),
    }));
    const used = new Map<string, Set<number>>();
    // 先保留已填学校的记录，再分配有学历要求的行，最后按资料顺序填空行。
    const ordered = [...groups.entries()].sort(([, a], [, b]) =>
      Number(Boolean(b.school)) - Number(Boolean(a.school)) || b.levels.size - a.levels.size);
    for (const [key, group] of ordered) {
      const scope = typeof key === 'number' ? 'rows' : key.fieldType;
      const taken = used.get(scope) ?? new Set<number>();
      // 已有学校但无法把成绩归到其中一行时，不能按资料顺序猜测。
      if (typeof key !== 'number' && (key.fieldType === FieldType.GPA || key.fieldType === FieldType.RANKING)
        && (fields.some(item => item.fieldType === FieldType.SCHOOL) || records.length > 1)) {
        indexes.set(key, -1);
        continue;
      }
      const matches = records.filter(({ school, level }) => (!group.school || group.school === school) && (
        !group.levels.size || (group.levels.size === 1 && level !== null && group.levels.has(level))
      ));
      // 同校多段经历仍需学历消除歧义，不能仅因另一行先占用了一条就猜测剩余的记录。
      const index = group.school && matches.length !== 1 ? -1
        : matches.find(item => !taken.has(item.index))?.index ?? -1;
      if (index !== -1) taken.add(index);
      used.set(scope, taken);
      for (const member of group.members) indexes.set(member, index);
    }
    return indexes;
  }

  private educationLevel(item: UserProfile['education'][number]): string | null {
    return this.classifyEducationLevel(`${item.degree} ${item.academicDegree || ''}`);
  }

  private getEducationLevelHint(element: FormControl): string | null {
    const identifiers = FieldMatcher.extractIdentifiers(element);
    // 单选组首个选项的 id、标签（例如“本科”）并不代表整组的目标学历。
    return this.classifyEducationLevel(isChoiceControl(element)
      ? `${identifiers.name} ${getChoiceQuestion(element)}`
      : `${identifiers.name} ${identifiers.id} ${identifiers.placeholder} ${identifiers.labelText}`);
  }

  private getEnclosingEducationLevel(current: Element | null): string | null {
    for (let depth = 0; current && current !== document.body && depth < 7; depth += 1, current = current.parentElement) {
      const ownLabels = Array.from(current.children)
        .filter(child => /^(H[1-6]|LEGEND)$/.test(child.tagName) || child.matches('[role="heading"], [class*="title" i]'))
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
      { key: 'master', pattern: /硕士|研究生|master|postgraduate|(?:^|[^a-z])graduate(?![\s_.-]*(?:date|year|time|month))(?:[^a-z]|$)/ },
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
      if (anchor === FieldType.SCHOOL && !anchors.length) continue;

      // 同一行可能有多层网格。优先按最近的唯一学校、公司或项目名归组，
      // 不能因说明文字太长或日期内有“至今”复选框而另开一行。
      const controls = members.map(field => field.element);
      const identities = new Map(members.map(field => [field.element, field.fieldType]));
      const blocks = members.map(field => {
        if (isMihoyoResume()) {
          const row = field.element.closest('.rfe-resume-form-pc-form-list-renderer-content > .ant-row');
          const local = row && anchors.filter(item => row.contains(item.element));
          if (local?.length === 1) return local[0].element;
        }
        if (!anchors.length) return findLogicalFormBlock(field.element, controls, identities);
        let parent = field.element.parentElement;
        for (let depth = 0; parent && parent !== document.body && depth < 10; depth++, parent = parent.parentElement) {
          const matches = anchors.filter(item => parent?.contains(item.element));
          if (matches.length > 1) break;
          if (parent.matches('section, fieldset, [role="group"]') && !matches.length) break;
          if (matches.length === 1) {
            if (field.fieldType !== anchor && members.some(other => other !== field
              && other.fieldType === field.fieldType && parent?.contains(other.element))) break;
            return matches[0].element;
          }
        }
        return findLogicalFormBlock(field.element, controls, identities);
      });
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

      case FieldType.LAST_NAME_PINYIN:
        return profile.personal.lastNamePinyin || null;
      case FieldType.FIRST_NAME_PINYIN:
        return profile.personal.firstNamePinyin || null;
      case FieldType.NICKNAME:
        return profile.personal.nickname || null;
      case FieldType.HOMETOWN:
        return profile.personal.hometown || null;
      case FieldType.HOMEPAGE:
        return webLink(profile.personal.homepage);
      case FieldType.PORTFOLIO_URL:
        return webLink(profile.personal.portfolioUrl);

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
      case FieldType.SCHOOL_ADDRESS:
        return education?.schoolAddress?.trim()
          || (isMihoyoResume() && education?.school.trim() === '北京邮电大学' ? '北京市' : null);

      case FieldType.COLLEGE:
        return education?.college || null;

      case FieldType.EDUCATION_TYPE:
        return education?.educationType || null;

      case FieldType.MAJOR:
        return education?.major || null;

      case FieldType.MAJOR_CATEGORY:
        return education?.majorCategory || null;

      case FieldType.DEGREE:
        // 保留用户保存的“硕士研究生/本科”等完整层次；下拉框会再按网站选项匹配同义值。
        return education?.degree || null;

      case FieldType.ACADEMIC_DEGREE:
        return education?.academicDegree || null;

      case FieldType.RANKING:
        return education?.ranking || null;

      case FieldType.GPA:
        return education?.gpa || null;

      case FieldType.EDUCATION_START_DATE:
        return educationDates.start || null;

      case FieldType.GRADUATION_DATE:
        return educationDates.end || null;

      case FieldType.COMPANY:
        return experience?.company || null;
      case FieldType.INDUSTRY:
        return experience?.industry || null;
      case FieldType.WORK_LOCATION:
        return experience?.workLocation || null;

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
    const im = mihoyoIM(element);
    // 类型在前，撤销按逆序先核对并清除账号，再清除本次选中的微信类型。
    const controls = im && element === im.account ? [im.kind, element]
      : isChoiceControl(element) ? getChoiceGroup(element) : [element];
    const before = controls.map(control => this.readUndoValue(control));
    const checkValidation = isMihoyoResume() && !!element.closest('.ant-form-item:not(.ant-form-item-has-error)');
    try {
      if (im && element === im.kind) return false;
      if (isMihoyoResume() && element.id === 'resumeInfo_imList') {
        if (!im || !await selectMihoyoWechat(im.account, im.kind)) return false;
        if (!before[0]) this.recordSuccess(im.kind);
      }
      return await this.writeField(element, value);
    } finally {
      controls.forEach((control, index) => {
        this.rememberChange(control, before[index], this.readUndoValue(control));
      });
      if (checkValidation && this.previousValues.has(element)) this.initiallyValid.add(element);
    }
  }

  private async writeField(element: FormControl, value: string): Promise<boolean> {
    const adaptedValue = this.adaptValueForElement(element, value);
    if (element instanceof HTMLInputElement && isMihoyoDegree(element)) {
      return selectMihoyoDegree(element, adaptedValue);
    }
    if (element instanceof HTMLInputElement && ['radio', 'checkbox'].includes(element.type)) {
      return this.fillChoiceField(element, adaptedValue);
    }
    if (element instanceof HTMLInputElement && element.closest('.next-number-picker')) {
      element.focus();
      this.setComboboxSearchValue(element, adaptedValue);
      element.blur();
      await this.wait(60);
      return element.value.replace(/\s/g, '') === adaptedValue;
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

  private readUndoValue(element: FormControl): UndoValue {
    if (element instanceof HTMLInputElement && ['radio', 'checkbox'].includes(element.type)) return element.checked;
    if (element instanceof HTMLSelectElement) return element.selectedIndex;
    if (element instanceof HTMLInputElement && element.type === 'file') return element.files?.[0] ?? null;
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

    if (element.type === 'radio' && mihoyoField(element) === FieldType.EDUCATION_TYPE) {
      return selectMihoyoStudyForm(choices, value);
    }
    const desiredParts = value.split(/[,，、/|;；\n]+/).map(normalizeComparable).filter(Boolean);
    const matches = (choice: HTMLInputElement): boolean => {
      return desiredParts.some(part => doesChoiceMatch(choice.value, getChoiceLabel(choice), part));
    };
    const targets = choices.filter(matches);
    if (!targets.length) return false;

    if (element.type === 'radio') {
      const target = targets[0];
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
      }, element.closest('.next-select, .next-combobox') ? 1600 : 550);
      target = this.findDropdownCandidate(value, candidates);
    }

    if (!target) {
      target = await this.findVirtualizedDropdownCandidate(element, visibleBeforeOpen, value);
    }
    if (!target) {
      if (fusionSelection(element) !== undefined && element.value === value) this.setComboboxSearchValue(element, '');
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
      '.arco-select-popup', '.next-select-menu', '.next-combobox-menu', '.arco-cascader-popup',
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
      '.arco-select-option', '.arco-cascader-option', '.next-select-menu .next-menu-item',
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
      '.arco-select-option', '.arco-cascader-option', '.next-select-menu .next-menu-item',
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
    return Boolean(element.closest('.next-select, .next-combobox'))
      || ['list', 'both'].includes(element.getAttribute('aria-autocomplete') || '')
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
    const selected = fusionSelection(element);
    if (selected !== undefined) return selected;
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

  async uploadResume(fileInput: HTMLInputElement, resume: ResumeInfo): Promise<void> {
    // 预览后页面可能重新渲染，用户也可能已经手动选择了文件。
    if (!canSelectResume(fileInput, resume)) throw new Error('简历控件已变化或不接受该文件');
    const binary = atob(resume.fileData.slice(resume.fileData.indexOf(',') + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const file = new File([bytes], resume.fileName, { type: resumeMimeType(resume) });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    fileInput.files = transfer.files;
    this.rememberChange(fileInput, null, file);
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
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
