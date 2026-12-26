import { FormDetector, type UnmatchedField } from './formDetector';
import { isMihoyoResume } from './mihoyoDates';
import { isMihoyoAuxiliary } from './mihoyoResume';
import { findLogicalFormBlock, getDateRangeSide, getElementSection } from './formSections';
import { FormFiller, type FillFailure } from './formFiller';
import { OpenQuestionDetector } from './openQuestionDetector';
import type { PageScanField, PageScanSection } from './pageScan';
import { FieldMatcher } from '../utils/fieldMatcher';
import {
  getChoiceQuestion,
  getControlOptions,
  getLogicalControlValue,
  isChoiceControl,
  isLogicalChoiceRepresentative,
} from './controlSemantics';
import { extractApplicationPageMetadata } from './applicationRecordMetadata.ts';
import { createVisualRegionFillController } from './visualRegionFill.ts';
import { createInfoOverlayController } from './infoOverlay.ts';
import { runProgressiveFill } from './progressiveFill.ts';
import { findCustomInformationValue } from '../shared/learnedFields.ts';
import { getChineseFieldLabel } from '../shared/fieldLabels.ts';
import { detectProblemFromPage } from '../shared/problemDetector.ts';
import { FieldType } from '../shared/types';
import { buildProfileForResume, resolveResumeSelection, usesResumeSnapshot } from '../shared/resumes.ts';
import type {
  DetectedField,
  FillResult,
  FocusedFieldWriteResult,
  LearnedFieldValue,
  Message,
  MessageResponse,
  UserProfile,
} from '../shared/types';

async function sendRuntimeMessage<T = any>(message: Message): Promise<MessageResponse<T>> {
  try {
    return await chrome.runtime.sendMessage(message) as MessageResponse<T>;
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

// 初始化
const formDetector = new FormDetector();
const formFiller = new FormFiller();

// 必选下拉可能没有空选项。只有本人确认并且未观察到手填时才提供重新加载入口。
const campusEditor = window === window.top && (location.hostname === 'jobs.mihoyo.com' || [
  'campus-talent.alibaba.com/personal/resume',
  'join.qq.com/resumeedit.html',
  'jobs.bytedance.com/campus/resume/edit',
  'zhaopin.meituan.com/web/personal-center/resume-detail',
].includes(location.hostname + location.pathname));
let manualChanges = false;
let fillPage = '';
if (campusEditor) {
  const onEdit = (event: Event) => {
    if (event.target instanceof HTMLInputElement && (event.target.type === 'checkbox'
      || (isMihoyoResume() && event.target.type === 'radio'))
      && event.type !== 'click') return;
    if (event.isTrusted && !event.composedPath().some(node =>
      node instanceof Element && node.matches('[data-job-applymate-ui], [data-job-applymate-overlay]'))) manualChanges = true;
  };
  document.addEventListener('click', event => {
    if (event.target instanceof HTMLInputElement && ['checkbox', 'radio'].includes(event.target.type)) onEdit(event);
    // 下拉菜单和日历的选择不一定触发原生输入事件，用户操作后不再建议重载。
    if (isMihoyoResume() && event.target instanceof Element
      && event.target.closest('.ant-select-dropdown, .ant-picker-dropdown, .ant-select-clear, .ant-picker-clear')) onEdit(event);
  }, true);
  document.addEventListener('input', onEdit, true);
  document.addEventListener('change', onEdit, true);
}
const visualRegionFillController = createVisualRegionFillController({
  sendRuntimeMessage,
  fillElementValues: (values, shouldContinue) => formFiller.fillElementValues(
    values as Parameters<FormFiller['fillElementValues']>[0],
    shouldContinue,
  ),
  onFillComplete: () => showFailureReview(formFiller.getLastFailures()),
});
let aiPageFillRunning = false;
let quickFillRunning = false;
let lastFocusedControl:
  | HTMLInputElement
  | HTMLTextAreaElement
  | HTMLSelectElement
  | null = null;

let infoOverlayController: ReturnType<typeof createInfoOverlayController>;

function getProfileForFill(resumeId?: string | null) {
  return sendRuntimeMessage<UserProfile>({
    type: 'GET_USER_PROFILE',
    payload: isMihoyoResume() ? { withNamePinyin: true, resumeId } : null,
  });
}

async function getLearnedFieldValues(): Promise<Record<string, LearnedFieldValue>> {
  const response = await sendRuntimeMessage<Record<string, LearnedFieldValue>>({
    type: 'GET_LEARNED_FIELD_VALUES',
    payload: { domain: window.location.hostname },
  });
  return response.success && response.data ? response.data : {};
}

function isWritableControl(
  target: EventTarget | null
): target is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  if (
    !(target instanceof HTMLInputElement) &&
    !(target instanceof HTMLTextAreaElement) &&
    !(target instanceof HTMLSelectElement)
  ) {
    return false;
  }
  if (target.disabled) return false;

  if (target instanceof HTMLInputElement) {
    const unsupportedTypes = new Set([
      'hidden',
      'file',
      'button',
      'submit',
      'reset',
      'image',
    ]);
    if (unsupportedTypes.has(target.type.toLowerCase())) return false;
    if (target.readOnly) {
      return target.getAttribute('role') === 'combobox'
        || Boolean(target.closest('.ant-picker, .el-date-editor, .arco-picker, .semi-datepicker, [data-picker]'));
    }
  }

  if (target instanceof HTMLTextAreaElement && target.readOnly) return false;
  return true;
}

async function applyValueToFocusedControl(value: string): Promise<FocusedFieldWriteResult> {
  // 主页面当前聚焦的是 iframe 时，不使用主页面残留的旧字段，让后台继续到子 frame 查找。
  if (document.activeElement instanceof HTMLIFrameElement) {
    return { written: false, reason: 'NO_FOCUSED_FIELD' };
  }
  if (!lastFocusedControl && isWritableControl(document.activeElement)) {
    lastFocusedControl = document.activeElement;
  }
  if (!lastFocusedControl) {
    return { written: false, reason: 'NO_FOCUSED_FIELD' };
  }
  if (!lastFocusedControl.isConnected) {
    lastFocusedControl = null;
    return { written: false, reason: 'FIELD_DETACHED' };
  }
  if (!isWritableControl(lastFocusedControl)) {
    return { written: false, reason: 'FIELD_NOT_WRITABLE' };
  }

  const written = await formFiller.fillFocusedControl(lastFocusedControl, value);
  return written
    ? { written: true }
    : { written: false, reason: 'VALUE_REJECTED' };
}

function initializeDetection() {
  // 延迟检测，等待动态内容加载
  setTimeout(() => {
    formDetector.detectFields();
    injectAIButtons();
  }, 1000);

  // 开始监听 DOM 变化
  formDetector.startObserving((fields) => {
    if (fields.length > 0) {
      console.log(`Re-detected ${fields.length} fields`);
      injectAIButtons();
    }
  });
}

async function handleAIPageFill(resumeId?: string | null, allowResume = true, fillId?: number) {
  aiPageFillRunning = true;
  const status = showAIRegionStatus('正在扫描整页表单...');
  const requestId = crypto.randomUUID();
  let cancelled = false;
  let filledCount = 0;
  let uploadedResumeCount = 0;

  status.setCancelHandler(async () => {
    if (cancelled) return;
    cancelled = true;
    status.update('正在终止 AI 扫描填充...');
    await sendRuntimeMessage({
      type: 'CANCEL_AI_FILL',
      payload: { requestId },
    });
    status.update('AI 扫描填充已终止', 'warning');
  });

  try {
    const response = await getProfileForFill(resumeId);
    if (!response.success || !response.data) {
      throw new Error('请先在插件选项页面中设置个人信息');
    }
    const fillProfile = buildProfileForResume(response.data, resumeId);

    status.update('正在用本地资料快速填写已识别字段...');
    const unmatched = await fillLocalFields(fillProfile, fillId, () => !cancelled);
    if (cancelled) return;
    filledCount = formFiller.getFilledCount();
    // 紧急联系人等只接受用户明确补录的答案，不让模型从候选人资料里猜。
    for (const item of unmatched) {
      if (isThirdParty(item.identifiers) && !getControlValue(item.element)) {
        formFiller.markUnresolvedField(item.element, getUnmatchedFieldLabel(item));
      }
    }
    const scannedFields = collectPageScanFields();
    const selectedResume = resolveResumeSelection(response.data, resumeId);
    const fileInput = allowResume && formDetector.getResumeTarget(selectedResume).input;
    if (fileInput && selectedResume) {
      await formFiller.uploadResume(fileInput, selectedResume);
      uploadedResumeCount++;
    }
    if (scannedFields.length === 0) {
      status.update(
        filledCount > 0 || uploadedResumeCount > 0
          ? `已填 ${filledCount} 项${uploadedResumeCount > 0 ? `，上传简历 ${uploadedResumeCount} 处` : ''}`
          : '未检测到可扫描的空白表单字段',
        filledCount > 0 || uploadedResumeCount > 0 ? 'success' : 'warning',
      );
      showFailureReview(formFiller.getLastFailures());
      return;
    }

    const aiFieldCount = scannedFields.length;
    status.update(`AI 将逐项补填 ${aiFieldCount} 个剩余字段，已完成 ${filledCount} 项...`);
    filledCount += await fillPageScanProgressively(
      scannedFields,
      requestId,
      resumeId,
      () => !cancelled,
      ({ processedCount, filledCount: aiFilledCount, label }) => {
        status.update(
          `AI 补填 ${processedCount}/${aiFieldCount}：${label || '未命名字段'}；累计已填 ${filledCount + aiFilledCount} 项`,
        );
      },
    );

    if (cancelled) return;

    // 只复盘真正的正式必填项；组件内部辅助输入框和无标题控件不打扰用户。
    const remainingFields = collectPageScanFields();
    for (const candidate of collectUnresolvedReviewCandidates(
      remainingFields.map(field => ({ element: field.element, preferredLabel: field.label })),
    )) {
      formFiller.markUnresolvedField(candidate.element, candidate.label);
    }

    status.update(
      `AI 扫描填充完成：已填 ${filledCount} 项${uploadedResumeCount > 0 ? `，上传简历 ${uploadedResumeCount} 处` : ''}`,
      'success',
    );
    showFailureReview(formFiller.getLastFailures());
  } catch (error) {
    if (cancelled) return;
    console.error('AI page scan fill failed:', error);
    for (const candidate of collectUnresolvedReviewCandidates(
      collectPageScanFields().map(field => ({
        element: field.element,
        preferredLabel: field.label,
      })),
    )) {
      formFiller.markUnresolvedField(candidate.element, candidate.label);
    }
    status.update(
      `AI 扫描已停止：${error instanceof Error ? error.message : '未知错误'}；已填写的 ${filledCount} 项会保留`,
      filledCount > 0 || uploadedResumeCount > 0 ? 'warning' : 'error',
    );
    showFailureReview(formFiller.getLastFailures());
  } finally {
    aiPageFillRunning = false;
  }
}

function isThirdParty(identifiers: ReturnType<typeof FieldMatcher.extractIdentifiers>): boolean {
  const { name, id, placeholder, labelText, contextText } = identifiers;
  return FieldMatcher.isThirdPartyContact(name, id, placeholder, labelText, contextText);
}

function scanLocalFields(profile: UserProfile, learned: Record<string, LearnedFieldValue>) {
  const fields = formDetector.detectFields().filter(field => isLikelyApplicationControl(field.element));
  const unmatched = formDetector.getUnmatchedFields().filter(({ element }) =>
    !getControlValue(element) && isLikelyApplicationControl(element));
  const extras = unmatched.flatMap(item => {
    const { element, identifiers } = item;
    const section = getElementSection(element);
    if (usesResumeSnapshot(profile) && (section === 'education' || section === 'experience' || section === 'projects')) return [];
    const label = getUnmatchedFieldLabel(item);
    const entry = learned[formFiller.getFieldSignature(element)];
    // 旧版可能把紧急电话记成 personal.phone。第三方字段只复用明确保存的补填答案。
    const thirdParty = isThirdParty(identifiers);
    const saved = thirdParty && entry?.profilePath?.startsWith('personal.')
      ? '' : formFiller.getLearnedValue(entry, profile);
    const canReuseLabel = !thirdParty || FieldMatcher.isThirdPartyContact('', '', '', label, '');
    const value = saved || (canReuseLabel ? findCustomInformationValue(profile.customInformation, label) : '');
    return value ? [{ element, label, value }] : [];
  });
  return { fields, unmatched, extras };
}

async function fillLocalFields(profile: UserProfile, fillId?: number, shouldContinue = () => true) {
  const learned = await getLearnedFieldValues();
  if (!shouldContinue()) return [];
  formFiller.beginFillSession(fillId);
  fillPage = location.href;
  await formFiller.prepareDynamicSections(profile);
  let scan = scanLocalFields(profile, learned);
  const attempted = new Set<DetectedField['element']>();
  // 联动可能异步替换或显示后续控件。每轮按完整页面编号，只补新控件，避免反复触发校验。
  const maxPasses = 4;
  let deadline = 0;
  let passes = 0;
  while (shouldContinue()) {
    const revision = formDetector.controlRevision;
    const targets = [...scan.fields, ...scan.extras].filter(({ element }) =>
      !attempted.has(element) && !getControlValue(element));
    if (targets.length) {
      const changes = formFiller.changeCount;
      await formFiller.fillForm(scan.fields, profile, learned, attempted);
      await formFiller.fillElementValues(scan.extras.filter(({ element }) =>
        !attempted.has(element) && !getControlValue(element)), shouldContinue);
      for (const { element } of targets) attempted.add(element);
      if (++passes >= maxPasses) break;
      // 仅实际写入能触发后续联动。无关 DOM 变化不延长等待，超时仍补扫一次隐藏转可见的控件。
      if (formFiller.changeCount !== changes) deadline = performance.now() + 1400;
    }
    const remaining = deadline - performance.now();
    if (!shouldContinue() || remaining <= 0) break;
    await formDetector.waitForControlChange(revision, remaining);
    scan = scanLocalFields(profile, learned);
  }
  return scan.unmatched;
}

async function fillSection(resumeId?: string | null, allowResume = true, fillId?: number): Promise<FillResult> {
  const response = await getProfileForFill(resumeId);
  if (!response.success || !response.data) throw new Error(response.error || '请先保存个人资料');
  const profile = buildProfileForResume(response.data, resumeId);
  const unmatched = await fillLocalFields(profile, fillId);
  const selected = resolveResumeSelection(response.data, resumeId);
  let uploadedCount = 0;
  let uploadFailures = 0;
  const input = allowResume && formDetector.getResumeTarget(selected).input;
  if (input && selected) {
    try {
      await formFiller.uploadResume(input, selected);
      uploadedCount++;
    } catch {
      uploadFailures++;
    }
  }

  for (const candidate of collectUnresolvedReviewCandidates(
    unmatched.map(item => ({ element: item.element, preferredLabel: getUnmatchedFieldLabel(item) })),
  )) {
    formFiller.markUnresolvedField(candidate.element, candidate.label);
  }
  const failures = formFiller.getLastFailures();
  showFailureReview(failures);
  return { filledCount: formFiller.getFilledCount(), pendingCount: failures.length, uploadedCount, uploadFailures };
}

function startAIRegionSelection() {
  formFiller.beginFillSession();
  visualRegionFillController.beginVisualRegionFill();
}

type ScannedPageField = PageScanField & {
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
};

function collectPageScanFields(): ScannedPageField[] {
  const roots: ParentNode[] = [document];
  for (let index = 0; index < roots.length; index++) {
    for (const host of Array.from(roots[index].querySelectorAll('*'))) {
      if (host.matches('[data-job-applymate-ui], [data-job-applymate-overlay]')) continue;
      if (host.shadowRoot && !roots.includes(host.shadowRoot)) roots.push(host.shadowRoot);
    }
  }
  const elements = roots.flatMap(root => Array.from(
    root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      'input:not([type="hidden"]):not([type="file"]):not([type="password"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]):not([type="range"]):not([type="color"]), textarea, select',
    ),
  )).filter(element => {
    const root = element.getRootNode();
    if (
      root instanceof ShadowRoot
      && root.host.matches('[data-job-applymate-ui], [data-job-applymate-overlay]')
    ) return false;
    if (!isLogicalChoiceRepresentative(element)) return false;
    const visible = element.getClientRects().length > 0
      || (isChoiceControl(element) && getControlOptions(element).length > 0);
    if (!visible || element.disabled) return false;
    if ('readOnly' in element && element.readOnly && !isSelectLikeControl(element)) {
      return false;
    }
    return isLikelyApplicationControl(element);
  });
  const blockIds = new WeakMap<HTMLElement, string>();
  const blockRows = new Map<PageScanSection, Map<HTMLElement, number>>();
  const fieldIdentities = new Map(elements.map(element => {
    const identifiers = FieldMatcher.extractIdentifiers(element);
    const identity = (identifiers.labelText || identifiers.name || identifiers.placeholder)
      .replace(/\d+/g, '#')
      .replace(/\s+/g, '')
      .toLowerCase();
    return [element, identity] as const;
  }));
  let nextBlockId = 1;

  // 先给完整表单编号。若先过滤已填项，第二段经历会被重新编号为第一段。
  return elements.map((element, index) => {
    const container = element.closest<HTMLElement>(
      '[data-form-field-id], [data-form-field-name], [data-form-field-i18n-name]',
    );
    const name = (
      element.getAttribute('data-form-field-name') ||
      container?.getAttribute('data-form-field-name') ||
      element.getAttribute('data-form-field-id') ||
      container?.getAttribute('data-form-field-id') ||
      (element as HTMLInputElement).name ||
      ''
    ).trim();
    const identifiers = FieldMatcher.extractIdentifiers(element);
    const label = (
      (isChoiceControl(element) ? getChoiceQuestion(element) : '') ||
      element.getAttribute('data-form-field-i18n-name') ||
      container?.getAttribute('data-form-field-i18n-name') ||
      identifiers.labelText ||
      identifiers.placeholder ||
      ''
    ).trim();
    const section: PageScanSection = getElementSection(element) || 'other';
    const block = findLogicalFormBlock(element, elements, fieldIdentities);
    let blockId = blockIds.get(block);
    if (!blockId) {
      blockId = `block-${nextBlockId++}`;
      blockIds.set(block, blockId);
    }
    const rows = blockRows.get(section) || new Map<HTMLElement, number>();
    if (!blockRows.has(section)) blockRows.set(section, rows);
    if (!rows.has(block)) rows.set(block, rows.size);
    const side = getDateRangeSide(element);
    const context = `${getPageSectionName(section)}；${(container?.textContent || element.parentElement?.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300)}`;

    return {
      element,
      index,
      rowIndex: rows.get(block) || 0,
      section,
      name,
      label,
      type: side
        ? 'date-' + side
        : isChoiceControl(element)
          ? element.type
          : (element.getAttribute('role') === 'combobox' ? 'combobox' : element.tagName.toLowerCase()),
      options: getKnownOptions(element, label, name),
      context,
      blockId,
      blockContext: `${getPageSectionName(section)}；${(block.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 500)}`,
    };
  }).filter(field => !getControlValue(field.element) && formFiller.canAutoFillField(field.element)
    && !isThirdParty(FieldMatcher.extractIdentifiers(field.element)));
}

function isLikelyApplicationControl(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
): boolean {
  if (isMihoyoAuxiliary(element)) return false;
  const identifiers = FieldMatcher.extractIdentifiers(element);
  if (FieldMatcher.isVerificationCode(
    identifiers.name, identifiers.id, identifiers.placeholder, identifiers.labelText, identifiers.autocomplete,
  )) return false;
  const semanticText = `${identifiers.name} ${identifiers.labelText} ${identifiers.placeholder} ${identifiers.contextText}`
    .replace(/\s+/g, ' ')
    .toLowerCase();
  const applicationWords = /申请|应聘|求职|简历|个人信息|联系方式|教育|学历|学校|专业|实习|工作经历|项目经历|技能|证件|application|candidate|resume|education|employment|experience|project|skills?/i;
  const utilityWords = /搜索|查询|验证码|订阅|登录|注册|search|captcha|newsletter|sign\s*in|log\s*in/i;
  if (utilityWords.test(semanticText) && !applicationWords.test(semanticText)) return false;
  if (getElementSection(element)) return true;
  if (element.required || element.getAttribute('aria-required') === 'true') return true;
  if (element.closest(
    '[data-form-field-id], [data-form-field-name], [data-form-field-i18n-name], [class*=applyForm], [class*=formItem], [class*=form-item]'
  )) return true;
  const form = element.closest('form');
  if (!form) return false;
  const formText = (form.textContent || '').replace(/\s+/g, ' ').slice(0, 3000);
  const controlCount = form.querySelectorAll('input:not([type="hidden"]), textarea, select').length;
  return controlCount >= 2 && applicationWords.test(`${formText} ${semanticText}`);
}

function getUnmatchedFieldLabel(unmatched: UnmatchedField): string {
  return unmatched.identifiers.labelText || unmatched.identifiers.placeholder;
}

function collectUnresolvedReviewCandidates(
  items: Array<{
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    preferredLabel?: string;
  }>,
): Array<{
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  label: string;
}> {
  const seenContainers = new Set<Element>();
  const candidates: Array<{
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    label: string;
  }> = [];

  for (const item of items) {
    const { element } = item;
    if (!element.isConnected || element.disabled || getControlValue(element)) continue;
    // 失败复盘关注所有有明确问题名称的网申字段，不再只依赖 required 标记。
    // 很多招聘系统会在提交时才校验必填，DOM 中并没有 required 属性。
    if (!isLikelyApplicationControl(element)) continue;

    const label = getMeaningfulReviewLabel(element, item.preferredLabel);
    if (!label) continue;

    const container = getReviewControlContainer(element);
    if (seenContainers.has(container)) continue;
    seenContainers.add(container);
    candidates.push({ element, label });
  }

  return candidates;
}

function getReviewControlContainer(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
): Element {
  if (isChoiceControl(element)) {
    return element.closest('.ant-radio-group, [role="radiogroup"], [role="group"], fieldset')
      || element.closest('label')
      || element.parentElement
      || element;
  }
  return element.closest(
    '[data-form-field-id], [data-form-field-name], [data-form-field-i18n-name], [class*=applyFormItem], [class*=formItem], [class*=form-item]'
  ) || element;
}

function getMeaningfulReviewLabel(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  preferredLabel = '',
): string {
  const identifiers = FieldMatcher.extractIdentifiers(element);
  const container = getReviewControlContainer(element);
  const rawLabels = [
    (isChoiceControl(element) ? getChoiceQuestion(element) : ''),
    element.getAttribute('data-form-field-i18n-name') || '',
    container.getAttribute('data-form-field-i18n-name') || '',
    preferredLabel,
    identifiers.labelText,
    element.getAttribute('aria-label') || '',
    identifiers.placeholder,
  ];

  for (const raw of rawLabels) {
    const label = raw
      .replace(/^[\s*＊]+|[\s*＊：:]+$/g, '')
      .replace(/\s+/g, ' ')
      .replace(/^(?:请输入|请填写|请选择|请选取)\s*/i, '')
      .replace(/\s*[（(]?(?:必填|required)[）)]?\s*$/i, '')
      .trim();
    if (!label || label.length > 100) continue;
    if (/^(?:unknown|未知|未识别字段|请输入|请填写|请选择|输入|选择|search|搜索|please\s+(?:enter|input|select|choose))$/i.test(label)) {
      continue;
    }
    const matchedType = FieldMatcher.matchFieldType(
      identifiers.name,
      identifiers.id,
      identifiers.placeholder,
      identifiers.labelText,
      identifiers.type,
      identifiers.autocomplete,
      identifiers.contextText,
    ).fieldType;
    return getChineseFieldLabel(label, matchedType);
  }
  return '';
}

function isSelectLikeControl(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): boolean {
  return element.getAttribute('role') === 'combobox'
    || Boolean(element.closest(
      '.ant-picker, .ant-select, .el-date-editor, .el-select, .arco-picker, .arco-select, .semi-datepicker, .semi-select, [data-picker], [data-select]',
    ));
}

function getControlValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): string {
  return getLogicalControlValue(element);
}

function getPageSectionName(section: PageScanSection): string {
  return {
    personal: '基本信息',
    education: '教育经历',
    experience: '实习经历',
    projects: '项目经历',
    other: '其它表单',
  }[section];
}

async function fillPageScanProgressively(
  fields: ScannedPageField[],
  requestId: string,
  resumeId: string | null | undefined,
  shouldContinue: () => boolean,
  onProgress: (progress: { processedCount: number; filledCount: number; label: string }) => void,
): Promise<number> {
  const orderedFields = [...fields]
    .sort((a, b) => {
      const requiredPriority = Number(!isRequiredControl(a.element)) - Number(!isRequiredControl(b.element));
      return requiredPriority
        || getDateRangeFillPriority(a.element) - getDateRangeFillPriority(b.element);
    });
  const result = await runProgressiveFill({
    items: orderedFields,
    shouldContinue,
    resolveValue: async field => {
      if (!field.element.isConnected || getControlValue(field.element)) return null;
      const response = await sendRuntimeMessage<Record<string, string>>({
        type: 'AI_FILL_SECTION',
        payload: {
          requestId,
          resumeId,
          section: field.section,
          domain: window.location.hostname,
          fields: [{
            index: field.index,
            rowIndex: field.rowIndex,
            name: field.name,
            label: field.label,
            type: field.type,
            options: field.options,
            context: field.context,
            blockId: field.blockId,
            blockContext: field.blockContext,
          }],
        },
      });
      if (!response.success || !response.data) {
        throw new Error(response.error || 'AI 未返回当前字段的结果');
      }
      return response.data[String(field.index)] || null;
    },
    applyValue: async (field, value) => {
      if (!field.element.isConnected || getControlValue(field.element)) return false;
      return await formFiller.fillElementValues(
        [{ element: field.element, value }],
        shouldContinue,
      ) > 0;
    },
    onProgress: progress => onProgress({
      processedCount: progress.processedCount,
      filledCount: progress.filledCount,
      label: progress.item.label,
    }),
  });

  return result.filledCount;
}

function isRequiredControl(element: Element): boolean {
  return element.hasAttribute('required') || element.getAttribute('aria-required') === 'true';
}

function showAIRegionStatus(initialText: string) {
  const element = document.createElement('div');
  const textElement = document.createElement('span');
  const cancelButton = document.createElement('button');
  element.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:1000005;max-width:440px;padding:12px 14px;border-radius:8px;background:#24262d;color:#fff;box-shadow:0 6px 24px rgba(0,0,0,.28);font:500 13px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;align-items:center;gap:12px;';
  textElement.textContent = initialText;
  cancelButton.type = 'button';
  cancelButton.textContent = '终止';
  cancelButton.style.cssText = 'flex:none;padding:5px 10px;border:1px solid rgba(255,255,255,.65);border-radius:5px;background:transparent;color:#fff;cursor:pointer;font:500 12px inherit;';
  element.append(textElement, cancelButton);
  document.body.appendChild(element);

  return {
    setCancelHandler(handler: () => void | Promise<void>) {
      cancelButton.onclick = () => {
        cancelButton.disabled = true;
        cancelButton.textContent = '终止中';
        void handler();
      };
    },
    update(text: string, type: 'normal' | 'success' | 'warning' | 'error' = 'normal') {
      textElement.textContent = text;
      element.style.background = type === 'success'
        ? '#15803d'
        : type === 'warning'
          ? '#a16207'
          : type === 'error'
            ? '#b91c1c'
            : '#24262d';
      if (type !== 'normal') {
        cancelButton.remove();
        setTimeout(() => element.remove(), 5000);
      }
    },
  };
}

function getKnownOptions(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  label: string,
  name: string,
): string[] {
  const semanticOptions = getControlOptions(element);
  if (semanticOptions.length > 0) return semanticOptions;
  if (element instanceof HTMLSelectElement) {
    return Array.from(element.options)
      .filter(option => !option.disabled && Boolean(option.value || option.text.trim()))
      .map(option => option.text.trim())
      .filter(Boolean);
  }
  const controlledId = element.getAttribute('aria-controls') || element.getAttribute('aria-owns');
  if (controlledId) {
    const controlled = document.getElementById(controlledId);
    const options = Array.from(controlled?.querySelectorAll<HTMLElement>('[role="option"]') || [])
      .map(option => (option.textContent || '').trim()).filter(Boolean);
    if (options.length > 0) return options;
  }
  if (label === '学历类型' || label === '学习形式' || name === 'education_type') {
    return ['海外及港澳台', '统招全日制', '统招非全日制', '自考', '其他'];
  }
  if (label === '学历' || name === 'degree') {
    return ['高中', '专科', '本科', '硕士研究生', '博士研究生'];
  }
  if (label.includes('学位') || name === 'academic_degree') {
    return ['无', '学士', '硕士', '博士'];
  }
  if (label.includes('政治面貌') || label.includes('政治状态') || name === 'political_status') {
    return ['中共党员', '中共预备党员', '共青团员', '群众', '民主党派', '无党派人士'];
  }
  return [];
}

function getDateRangeFillPriority(element: Element): number {
  const side = getDateRangeSide(element);
  return side === 'end' ? 0 : side === 'start' ? 1 : 2;
}

// 注入 AI 生成按钮到开放性问题旁
function injectAIButtons() {
  const detector = new OpenQuestionDetector();
  const openFields = detector.detect();

  for (const field of openFields) {
    if (field.element.parentElement?.querySelector('.ai-gen-btn')) continue;

    const btn = document.createElement('button');
    btn.className = 'ai-gen-btn';
    btn.textContent = 'AI 生成';
    btn.style.cssText = `
      margin-left: 8px; margin-top: 6px; padding: 4px 12px;
      background: linear-gradient(135deg, #667eea, #764ba2);
      color: white; border: none; border-radius: 4px;
      font-size: 12px; cursor: pointer; display: inline-block;
    `;

    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      btn.textContent = '生成中...';
      (btn as HTMLButtonElement).disabled = true;

      const response = await sendRuntimeMessage({
        type: 'GENERATE_ANSWER',
        payload: {
          questionText: field.questionText,
          context: field.context,
          fieldMaxLength: parseInt(field.element.getAttribute('maxlength') || '0') || undefined,
          language: /[一-鿿]/.test(field.questionText) ? 'zh' : 'en',
        },
      });

      if (response.success && response.data) {
        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype, 'value'
        )?.set || Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype, 'value'
        )?.set;

        if (nativeInputValueSetter) {
          nativeInputValueSetter.call(field.element, response.data.answer);
        } else {
          field.element.value = response.data.answer;
        }
        field.element.dispatchEvent(new Event('input', { bubbles: true }));
        field.element.dispatchEvent(new Event('change', { bubbles: true }));
        field.element.style.border = '2px solid #667eea';
        btn.textContent = 'AI 生成 ✓';
      } else {
        btn.textContent = '生成失败';
        console.error('Generation failed:', response.error);
      }

      setTimeout(() => {
        btn.textContent = 'AI 生成';
        (btn as HTMLButtonElement).disabled = false;
      }, 3000);
    });

    field.element.insertAdjacentElement('afterend', btn);
  }
}

function showFailureReview(failures: FillFailure[]): void {
  document.getElementById('job-applymate-failure-review')?.remove();
  if (failures.length === 0) return;

  const host = document.createElement('div');
  host.id = 'job-applymate-failure-review';
  host.dataset.jobApplymateUi = 'failure-review';
  host.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;width:min(460px,calc(100vw - 36px));max-height:min(680px,calc(100vh - 36px));margin:0;padding:0;border:0;background:transparent;color-scheme:light;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
    :host {
      all: initial !important;
      position: fixed !important;
      right: 18px !important;
      bottom: 18px !important;
      z-index: 2147483647 !important;
      width: min(460px, calc(100vw - 36px)) !important;
      max-height: min(680px, calc(100vh - 36px)) !important;
      display: block !important;
      color-scheme: light !important;
      font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif !important;
    }
    *, *::before, *::after { box-sizing: border-box !important; }
    section, div, strong, span, button, input, select, textarea {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif !important;
      text-transform: none !important;
      letter-spacing: normal !important;
    }
    button, input, select, textarea { font-size: 13px !important; line-height: 1.4 !important; }
  `;
  const panel = document.createElement('section');
  const header = document.createElement('div');
  const title = document.createElement('strong');
  const subtitle = document.createElement('span');
  const list = document.createElement('div');
  const skipAll = document.createElement('button');
  panel.style.cssText = 'width:100%;max-height:min(680px,calc(100vh - 36px));display:flex;flex-direction:column;overflow:hidden;border:1px solid #9fded0;border-radius:18px 18px 18px 6px;background:#f8fffd;color:#0b2630;box-shadow:0 24px 70px rgba(7,59,76,.28);font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;';
  header.style.cssText = 'padding:16px 18px 14px;background:linear-gradient(135deg,#073b4c,#0f766e);color:#fff;';
  title.style.cssText = 'display:block;font-size:16px;line-height:1.3;';
  subtitle.textContent = '选择“填写并记住”可保存答案。“仅填本项”只用于当前这条经历。';
  subtitle.style.cssText = 'display:block;margin-top:5px;color:rgba(255,255,255,.72);font-size:12px;';
  list.style.cssText = 'display:grid;gap:10px;padding:12px;overflow:auto;';
  skipAll.type = 'button';
  skipAll.textContent = '本次全部不填';
  skipAll.style.cssText = 'margin:0 12px 12px;min-height:38px;border:1px solid #bfd9d3;border-radius:10px;background:#fff;color:#526b6e;font-weight:650;cursor:pointer;';

  let remaining = failures.length;
  const updateTitle = () => {
    title.textContent = `${remaining} 项未能自动填写`;
    if (remaining === 0) host.remove();
  };
  updateTitle();
  header.append(title, subtitle);

  for (const failure of failures) {
    const row = document.createElement('div');
    const label = document.createElement('div');
    const reason = document.createElement('div');
    const options = formFiller.getCorrectionOptions(failure.element);
    const input = options.length > 0
      ? document.createElement('select')
      : document.createElement('input');
    const actions = document.createElement('div');
    const remember = document.createElement('button');
    const skip = document.createElement('button');
    const ruleLabel = document.createElement('div');
    const ruleInput = document.createElement('textarea');
    const saveHint = document.createElement('button');
    const feedback = document.createElement('div');
    row.dataset.failureReviewItem = 'true';
    label.dataset.failureReviewLabel = 'true';
    row.style.cssText = 'padding:12px;border:1px solid #d5e6e1;border-radius:12px;background:#fff;';
    label.textContent = failure.label || failure.fieldType;
    label.style.cssText = 'margin-bottom:7px;font-weight:700;color:#163b43;';
    reason.textContent = failure.incompleteRange
      ? '请在网页上补全这段经历的起止时间，插件已保留原值。'
      : failure.suggestion
      ? '根据当前实习单位推荐“' + failure.suggestion + '”，确认后才会填写。'
      : failure.attemptedValue
      ? `已尝试“${failure.attemptedValue.slice(0, 80)}”，但网页没有接受。`
      : '个人资料中没有找到这个问题的答案，请补充。';
    reason.style.cssText = 'margin:-2px 0 8px;color:#607477;font-size:12px;';
    if (input instanceof HTMLSelectElement) {
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = '请选择网站中的选项';
      input.appendChild(placeholder);
      for (const optionText of options) {
        const option = document.createElement('option');
        option.value = optionText;
        option.textContent = optionText;
        input.appendChild(option);
      }
      input.value = options.includes(failure.attemptedValue) ? failure.attemptedValue : '';
    } else {
      input.value = failure.attemptedValue || failure.suggestion || '';
      input.placeholder = `请输入“${failure.label || '该字段'}”的答案`;
      const sourceType = failure.element instanceof HTMLInputElement ? failure.element.type : '';
      input.type = sourceType === 'date' || sourceType === 'month' ? sourceType : 'text';
    }
    input.style.cssText = 'width:100%;min-height:38px;padding:8px 10px;box-sizing:border-box;border:1px solid #bfd9d3;border-radius:9px;background:#fff;color:#0b2630;outline:none;';
    actions.style.cssText = 'display:flex;gap:8px;margin-top:9px;';
    remember.type = 'button';
    // 重复行的字段签名不能标识学校或公司，避免把一行的答案记到其它行。
    const thisRowOnly = failure.fieldType === FieldType.SCHOOL_ADDRESS || failure.fieldType === FieldType.EDUCATION_TYPE
      || failure.fieldType === FieldType.INDUSTRY || failure.fieldType === FieldType.WORK_LOCATION;
    remember.textContent = thisRowOnly ? '仅填本项' : '填写并记住';
    remember.style.cssText = 'flex:1;min-height:34px;border:0;border-radius:9px;background:#0f766e;color:#fff;font-weight:700;cursor:pointer;';
    skip.type = 'button';
    skip.textContent = '本次不填';
    skip.style.cssText = 'min-height:34px;padding:0 12px;border:1px solid #d5e6e1;border-radius:9px;background:#f6faf9;color:#607477;font-weight:650;cursor:pointer;';
    feedback.style.cssText = 'min-height:0;margin-top:0;color:#c2410c;font-size:12px;';
    ruleLabel.textContent = 'AI 识别纠错（可选）';
    ruleLabel.style.cssText = 'margin-top:10px;color:#375a60;font-size:12px;font-weight:650;';
    ruleInput.rows = 2;
    ruleInput.placeholder = '例如：这是紧急联系人的电话，不是候选人本人的联系电话';
    ruleInput.style.cssText = 'width:100%;margin-top:5px;padding:7px 9px;box-sizing:border-box;border:1px solid #d5e6e1;border-radius:8px;background:#fbfefd;color:#0b2630;resize:vertical;outline:none;';
    saveHint.type = 'button';
    saveHint.textContent = '只保存识别纠错';
    saveHint.style.cssText = 'margin-top:6px;min-height:30px;padding:0 10px;border:1px solid #9fcfc5;border-radius:8px;background:#eefaf7;color:#0f766e;font-weight:650;cursor:pointer;';

    const removeRow = () => {
      row.remove();
      remaining--;
      updateTitle();
    };
    skip.onclick = removeRow;
    saveHint.onclick = async () => {
      const hint = ruleInput.value.trim();
      if (!hint) {
        feedback.textContent = '请先写下要告诉 AI 的识别规则';
        feedback.style.marginTop = '7px';
        return;
      }
      saveHint.disabled = true;
      saveHint.textContent = '正在保存...';
      const saved = await sendRuntimeMessage({
        type: 'SAVE_FIELD_RECOGNITION_HINT',
        payload: {
          domain: window.location.hostname,
          signature: failure.signature,
          label: failure.label,
          hint,
        },
      });
      feedback.style.marginTop = '7px';
      feedback.style.color = saved.success ? '#0f766e' : '#c2410c';
      feedback.textContent = saved.success
        ? '识别纠错已写入 AI 字段识别 Skill'
        : saved.error || '识别纠错保存失败';
      saveHint.disabled = false;
      saveHint.textContent = saved.success ? '识别纠错已保存' : '重新保存识别纠错';
    };
    remember.onclick = async () => {
      if (thisRowOnly && (!failure.element.isConnected || getLogicalControlValue(failure.element))) {
        feedback.textContent = '该项已有内容或已变更，请重新预览。';
        return;
      }
      const value = input.value.trim();
      if (!value) {
        feedback.textContent = '请先输入准备填写的值';
        feedback.style.marginTop = '7px';
        return;
      }
      remember.disabled = true;
      remember.textContent = '正在填写...';
      const count = await formFiller.fillElementValues([{ element: failure.element, value }]);
      if (count === 0) {
        feedback.textContent = '仍未写入，请填写网站下拉选项中显示的准确文字后重试';
        feedback.style.marginTop = '7px';
        remember.disabled = false;
        remember.textContent = '再次尝试';
        return;
      }
      if (thisRowOnly) {
        removeRow();
        return;
      }
      const saved = await sendRuntimeMessage({
        type: 'SAVE_LEARNED_FIELD_VALUE',
        payload: {
          domain: window.location.hostname,
          entry: {
            signature: failure.signature,
            label: failure.label,
            value,
            fieldType: failure.fieldType,
            updatedAt: new Date().toISOString(),
          },
          // attemptedValue 为空说明资料中原本没有答案；同时写回个人资料，
          // 让其它网站和后续 AI 请求也能复用，而不只绑定当前字段签名。
          saveAsProfileInformation: !failure.attemptedValue,
          recognitionHint: ruleInput.value.trim() || undefined,
        },
      });
      if (!saved.success) {
        feedback.textContent = saved.error || '已填写，但保存学习记录失败';
        feedback.style.marginTop = '7px';
        remember.disabled = false;
        remember.textContent = '重新保存';
        return;
      }
      removeRow();
    };
    actions.append(remember, skip);
    row.append(label, reason, input, actions, ruleLabel, ruleInput, saveHint, feedback);
    list.append(row);
  }

  skipAll.onclick = () => host.remove();
  panel.append(header, list, skipAll);
  shadow.append(style, panel);
  document.documentElement.append(host);
}

// 监听来自 popup 的消息
type ContentListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];
const onContentMessage: ContentListener = (message, _sender, sendResponse) => {
  if (message.type === 'PING_CONTENT') {
    sendResponse({ success: true, data: { ready: true, lastFillId: formFiller.lastFillId } });
    return true;
  }

  if (message.type === 'GET_PAGE_PROBLEM') {
    sendResponse({
      success: true,
      data: detectProblemFromPage(window.location.href, document.title),
    });
    return true;
  }

  if (message.type === 'OPEN_INFO_OVERLAY') {
    infoOverlayController.open(message.payload?.resumeId).then(() => {
      sendResponse({ success: true, data: { opened: true } });
    }).catch(error => {
      sendResponse({ success: false, error: error instanceof Error ? error.message : '信息浮窗打开失败' });
    });
    return true;
  }

  if (message.type === 'SET_INFO_OVERLAY_RESUME') {
    infoOverlayController.setResume(message.payload.resumeId).then(() => {
      sendResponse({ success: true, data: { updated: true } });
    }).catch(error => {
      sendResponse({ success: false, error: error instanceof Error ? error.message : '切换悬浮窗简历失败' });
    });
    return true;
  }

  if (message.type === 'GET_APPLICATION_PAGE_METADATA') {
    sendResponse({
      success: true,
      data: extractApplicationPageMetadata(document, window.location.href),
    });
    return true;
  }

  if (message.type === 'DETECT_FIELDS') {
    const detectedFields = formDetector.detectFields();
    sendResponse({
      success: true,
      data: {
        count: detectedFields.length,
        fields: detectedFields.map((f) => ({
          fieldType: f.fieldType,
          confidence: f.confidence
        }))
      }
    });
    return true;
  }

  if ((aiPageFillRunning || quickFillRunning)
    && ['FILL_FORM', 'START_AI_PAGE_FILL', 'START_AI_REGION_FILL', 'UNDO_LAST_FILL'].includes(message.type)) {
    sendResponse({ success: false, error: '当前页面正在填写，请完成后再操作' });
    return false;
  }

  if (message.type === 'FILL_FORM') {
    quickFillRunning = true;
    fillSection(message.payload?.resumeId, message.payload?.allowResume, message.payload?.fillId).then(data => {
      sendResponse({ success: true, data });
    }).catch((error) => {
      sendResponse({ success: false, error: error.message });
    }).finally(() => {
      quickFillRunning = false;
    });
    return true;
  }

  if (message.type === 'PREVIEW_FILL') {
    getProfileForFill(message.payload?.resumeId).then(async response => {
      if (!response.success || !response.data) {
        sendResponse({ success: false, error: '请先保存个人资料' });
        return;
      }
      const previewProfile = buildProfileForResume(response.data, message.payload?.resumeId);
      const additions = formFiller.previewDynamicSections(previewProfile);
      const resumeTarget = formDetector.getResumeTarget(resolveResumeSelection(response.data, message.payload?.resumeId));
      const learned = await getLearnedFieldValues();
      const { fields, extras } = scanLocalFields(previewProfile, learned);
      const items = formFiller.buildFillPreview(fields, previewProfile, learned);
      items.push(...extras.map(({ label, value }) => ({ fieldType: 'learned', label, value })));
      sendResponse({
        success: true,
        data: {
          items,
          detectedCount: fields.length + extras.length,
          additions,
          hasResumeInput: Boolean(resumeTarget.input),
          resumeInputCount: resumeTarget.count,
        },
      });
    }).catch(error => {
      sendResponse({ success: false, error: error instanceof Error ? error.message : '生成预览失败' });
    });
    return true;
  }

  if (message.type === 'UNDO_LAST_FILL') {
    quickFillRunning = true;
    formFiller.undoLastFill(message.payload?.fillId).then((count) => {
      document.getElementById('job-applymate-failure-review')?.remove();
      const { remainingRows, remainingFields, remainingValidation } = formFiller;
      const recoveryUrl = campusEditor && !manualChanges && fillPage === location.href
        && (location.hostname !== 'jobs.mihoyo.com' || (isMihoyoResume() && !remainingRows && !remainingFields))
        && (remainingRows || remainingFields || remainingValidation) ? fillPage : undefined;
      fillPage = '';
      const retainedRowReasons = [...formFiller.retainedRowReasons];
      sendResponse({ success: true, data: { count, remainingRows, remainingFields, remainingValidation, recoveryUrl, retainedRowReasons } });
    }).catch((error) => {
      sendResponse({ success: false, error: error instanceof Error ? error.message : '撤销失败' });
    }).finally(() => { quickFillRunning = false; });
    return true;
  }

  if (message.type === 'START_AI_PAGE_FILL') {
    void handleAIPageFill(message.payload?.resumeId, message.payload?.allowResume, message.payload?.fillId);
    sendResponse({ success: true, data: { started: true } });
    return false;
  }

  if (message.type === 'START_AI_REGION_FILL') {
    startAIRegionSelection();
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'APPLY_FOCUSED_FIELD') {
    applyValueToFocusedControl(message.payload.value).then((result) => {
      sendResponse({ success: true, data: result });
    }).catch((error) => {
      sendResponse({
        success: false,
        error: error instanceof Error ? error.message : '写入目标字段失败',
      });
    });
    return true;
  }
};

// 断线恢复可能再次注入脚本。复用仍存活的监听器，避免一次填写触发两次“添加”。
function installContentScript() {
  const frame = globalThis as typeof globalThis & { __offerConsoleListener?: ContentListener };
  if (frame.__offerConsoleListener && chrome.runtime.onMessage.hasListener(frame.__offerConsoleListener)) return;

  infoOverlayController = createInfoOverlayController({
    getProfile: async resumeId => {
      const response = await sendRuntimeMessage<UserProfile>({ type: 'GET_USER_PROFILE' });
      return response.success && response.data
        ? buildProfileForResume(response.data, resumeId)
        : null;
    },
    writeValue: async value => {
      const response = await sendRuntimeMessage<FocusedFieldWriteResult>({
        type: 'WRITE_FOCUSED_FIELD_FROM_PAGE',
        payload: { value },
      });
      return response.success && response.data
        ? response.data
        : { written: false, reason: response.error || 'VALUE_REJECTED' };
    },
    openSettings: () => chrome.runtime.openOptionsPage(),
  });
  document.addEventListener('focusin', (event) => {
    const target = event.target;
    if (isWritableControl(target)) {
      lastFocusedControl = target;
    }
  }, true);
  // 页面加载完成后检测表单
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeDetection);
  } else {
    initializeDetection();
  }

  chrome.runtime.onMessage.addListener(onContentMessage);
  frame.__offerConsoleListener = onContentMessage;
  const style = document.createElement('style');
  style.textContent = `
  @keyframes slideIn {
    from {
      transform: translateX(400px);
      opacity: 0;
    }
    to {
      transform: translateX(0);
      opacity: 1;
    }
  }

  @keyframes slideOut {
    from {
      transform: translateX(0);
      opacity: 1;
    }
    to {
      transform: translateX(400px);
      opacity: 0;
    }
  }
`;
  document.head.appendChild(style);
}

installContentScript();
