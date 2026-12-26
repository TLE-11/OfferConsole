import type { DetectedField, ResumeInfo } from '../shared/types';
import { inspectResumeInputs } from './resumeUpload';
import { getDateRangeSide, getElementSection } from './formSections';
import { FieldType } from '../shared/types';
import { FieldMatcher } from '../utils/fieldMatcher';
import { isMihoyoAuxiliary, mihoyoField } from './mihoyoResume';
import {
  getChoiceGroup,
  getChoiceQuestion,
  getControlOptions,
  isChoiceControl,
  isLogicalChoiceRepresentative,
} from './controlSemantics';

export interface UnmatchedField {
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  identifiers: ReturnType<typeof FieldMatcher.extractIdentifiers>;
}

export class FormDetector {
  private observer: MutationObserver | null = null;
  private detectedFields: DetectedField[] = [];
  private unmatchedFields: UnmatchedField[] = [];
  private observedRoots = new WeakSet<Node>();
  private searchRoots: ParentNode[] = [document];
  private discoveredRoots = new WeakSet<Node>();
  private redetectTimer: number | null = null;
  private revision = 0;
  private changeListener?: () => void;

  get controlRevision(): number {
    return this.revision;
  }

  // 复用页面已有的观察器。控件可能在填写前一项的过程中就已重建。
  waitForControlChange(since: number, timeoutMs: number): Promise<void> {
    if (this.revision !== since) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        window.clearTimeout(timer);
        this.changeListener = undefined;
        resolve();
      };
      const timer = window.setTimeout(finish, timeoutMs);
      this.changeListener = finish;
    });
  }

  private getSearchRoots(): ParentNode[] {
    this.discoverShadowRoots(document);
    return this.searchRoots;
  }

  private discoverShadowRoots(root: ParentNode): void {
    if (this.discoveredRoots.has(root as Node)) return;
    this.discoveredRoots.add(root as Node);
    for (const element of Array.from(root.querySelectorAll('*'))) {
      if (element.matches('[data-job-applymate-ui], [data-job-applymate-overlay]')) continue;
      if (!element.shadowRoot || this.searchRoots.includes(element.shadowRoot)) continue;
      this.searchRoots.push(element.shadowRoot);
      this.discoverShadowRoots(element.shadowRoot);
    }
  }

  // 检测页面中的所有表单字段
  detectFields(): DetectedField[] {
    this.detectedFields = [];
    this.unmatchedFields = [];

    const roots = this.getSearchRoots();
    const controls = roots.flatMap(root => Array.from(root.querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea, select')));
    controls.forEach(control => {
      if (isLogicalChoiceRepresentative(control)) this.analyzeElement(control);
    });

    console.log(`Detected ${this.detectedFields.length} form fields, ${this.unmatchedFields.length} unmatched`);
    return this.detectedFields;
  }

  // 分析单个元素
  private analyzeElement(
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
  ): void {
    const root = element.getRootNode();
    if (
      root instanceof ShadowRoot
      && root.host.matches('[data-job-applymate-ui], [data-job-applymate-overlay]')
    ) return;
    if (element instanceof HTMLInputElement && [
      'file', 'password', 'reset', 'image', 'range', 'color',
    ].includes(element.type.toLowerCase())) return;
    if (isMihoyoAuxiliary(element)) return;
    const mtRange = location.hostname === 'zhaopin.meituan.com'
      && element.matches('input[placeholder="在开始时间"],input[placeholder="结束时间"]')
      && !!element.closest('.work_experience_edit .modal_form');
    const isCombobox = mtRange || element.getAttribute('role') === 'combobox'
      || Boolean(element.closest('.ant-picker, .ant-select, .el-date-editor, .el-select, .arco-picker, .arco-select, .semi-datepicker, .semi-select, [data-picker], [data-select]'));

    const visible = element.getClientRects().length > 0
      || (isChoiceControl(element) && getChoiceGroup(element).some(choice => {
        const label = choice.id
          ? (choice.getRootNode() as Document | ShadowRoot)
            .querySelector(`label[for="${CSS.escape(choice.id)}"]`)
          : choice.closest('label');
        return Boolean(label && (label as HTMLElement).getClientRects().length > 0);
      }));
    if (
      !visible ||
      element.disabled ||
      ('readOnly' in element && element.readOnly && !isCombobox)
    ) {
      return;
    }

    // 提取元素标识符
    const identifiers = FieldMatcher.extractIdentifiers(element);
    if (isChoiceControl(element)) {
      const question = getChoiceQuestion(element);
      identifiers.labelText = question || identifiers.labelText;
      identifiers.contextText = `${identifiers.contextText} ${question} 选项 ${getControlOptions(element).join(' / ')}`.trim();
    }

    const section = getElementSection(element);
    if (section && section !== 'personal') {
      const heading = { education: '教育经历', experience: '实习经历', projects: '项目经历' }[section];
      identifiers.contextText = heading + ' ' + identifiers.contextText;
    }

    // 匹配字段类型
    let { fieldType, confidence } = FieldMatcher.matchFieldType(
      identifiers.name,
      identifiers.id,
      identifiers.placeholder,
      identifiers.labelText,
      identifiers.type,
      identifiers.autocomplete,
      identifiers.contextText,
    );

    // 区号和手机号同属一项。不能把整串手机号作为区号去搜索。
    const phoneItem = element.closest('.next-form-item, [class*="formItem"]');
    if (phoneItem && /手机|联系电话/.test(phoneItem.textContent || '')
      && phoneItem.querySelector('.next-number-picker input, input[aria-label="number picker" i]')) {
      if (element.matches('input[aria-label="number picker" i], .next-number-picker input')) {
        if (!FieldMatcher.isThirdPartyContact(identifiers.name, identifiers.id, identifiers.placeholder,
          identifiers.labelText, phoneItem.textContent || '') && !FieldMatcher.isVerificationCode(
          identifiers.name, identifiers.id, identifiers.placeholder, identifiers.labelText, identifiers.autocomplete)) {
          fieldType = FieldType.PHONE;
          confidence = 1;
        }
      } else if (fieldType === FieldType.PHONE && element.closest('.next-select')) return;
    }

    // 两端共用 start_end_time，不能用容器名称推断每个输入框的方向。
    const side = mtRange ? element.getAttribute('placeholder') === '结束时间' ? 'end' : 'start' : getDateRangeSide(element);
    if (side && !FieldMatcher.isThirdPartyContact(
      identifiers.name, identifiers.id, identifiers.placeholder, identifiers.labelText, identifiers.contextText,
    )) {
      const start = side === 'start';
      if (section === 'education') fieldType = start ? FieldType.EDUCATION_START_DATE : FieldType.GRADUATION_DATE;
      if (mtRange || section === 'experience') fieldType = start ? FieldType.START_DATE : FieldType.END_DATE;
      if (section === 'projects') fieldType = start ? FieldType.PROJECT_START_DATE : FieldType.PROJECT_END_DATE;
      if (mtRange || section && section !== 'personal') confidence = 1;
    }

    const exact = mihoyoField(element, identifiers);
    if (exact) {
      fieldType = exact;
      confidence = 1;
    }
    if (confidence >= 0.5 && fieldType !== FieldType.UNKNOWN) {
      this.detectedFields.push({
        element,
        fieldType,
        confidence,
        value: element.value
      });
    } else {
      this.unmatchedFields.push({ element, identifiers });
    }
  }

  // 开始监听DOM变化
  startObserving(callback: (fields: DetectedField[]) => void): void {
    if (this.observer) {
      return;
    }

    this.observer = new MutationObserver((mutations) => {
      let shouldRedetect = false;

      for (const mutation of mutations) {
        // 检查是否添加了新的表单元素
        if (mutation.addedNodes.length > 0) {
          for (const node of Array.from(mutation.addedNodes)) {
            if (node.nodeType === Node.ELEMENT_NODE) {
              const element = node as Element;
              if (element.matches('[data-job-applymate-ui], [data-job-applymate-overlay]')) {
                continue;
              }
              if (element.shadowRoot) {
                if (!this.searchRoots.includes(element.shadowRoot)) this.searchRoots.push(element.shadowRoot);
                this.discoverShadowRoots(element.shadowRoot);
              }
              this.discoverShadowRoots(element);
              if (
                element.tagName === 'INPUT' ||
                element.tagName === 'TEXTAREA' ||
                element.tagName === 'SELECT' ||
                element.querySelector('input, textarea, select')
              ) {
                shouldRedetect = true;
                break;
              }
            }
          }
        }

        if (shouldRedetect) break;
      }

      if (shouldRedetect) {
        if (this.redetectTimer !== null) window.clearTimeout(this.redetectTimer);
        this.redetectTimer = window.setTimeout(() => {
          this.redetectTimer = null;
          const fields = this.detectFields();
          this.observeShadowRoots();
          this.revision++;
          this.changeListener?.();
          callback(fields);
        }, 80);
      }
    });

    this.observer.observe(document.body, {
      childList: true,
      subtree: true
    });
    this.observedRoots.add(document.body);
    this.observeShadowRoots();

    console.log('Started observing DOM changes');
  }

  // 停止监听
  stopObserving(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.changeListener?.();
      this.observer = null;
      this.observedRoots = new WeakSet<Node>();
      if (this.redetectTimer !== null) window.clearTimeout(this.redetectTimer);
      this.redetectTimer = null;
      console.log('Stopped observing DOM changes');
    }
  }

  // 获取已检测的字段
  getDetectedFields(): DetectedField[] {
    return this.detectedFields;
  }

  // 获取未匹配的字段（供 LLM 语义匹配使用）
  getUnmatchedFields(): UnmatchedField[] {
    return this.unmatchedFields;
  }

  // 根据字段类型查找元素
  findFieldsByType(fieldType: FieldType): DetectedField[] {
    return this.detectedFields.filter((field) => field.fieldType === fieldType);
  }

  // 查找文件上传控件
  getResumeTarget(resume: ResumeInfo | null | undefined) {
    if (!resume) return { count: 0, input: undefined };
    const fileInputs = this.getSearchRoots().flatMap(root => Array.from(
      root.querySelectorAll<HTMLInputElement>('input[type="file"]')
    ));
    return inspectResumeInputs(fileInputs, resume);
  }

  private observeShadowRoots(): void {
    if (!this.observer) return;
    for (const root of this.getSearchRoots()) {
      if (!(root instanceof ShadowRoot) || this.observedRoots.has(root)) continue;
      this.observer.observe(root, { childList: true, subtree: true });
      this.observedRoots.add(root);
    }
  }
}
