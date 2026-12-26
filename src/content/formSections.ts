import type { FormControl } from './controlSemantics';
import { isMihoyoResume } from './mihoyoDates';

export type FormSection = 'personal' | 'education' | 'experience' | 'projects';

const moduleSelector = [
  '[class*=applyFormModuleWrapper]', '[class*=module i]', '[class*=card i]',
  '[class*=list i]', 'section', 'fieldset', '[role="group"]',
].join(',');

function sectionFromText(text: string): FormSection | null {
  // 合并模块以“公司或组织名称、职位或职责、工作描述”承载一段实习，不能再当项目添加。
  text = text.replace(/(?:添加|新增)(?:更多)?(?:项目经历|工作\/实习经历|实习经历|教育经历|工作经历|教育情况)/g, '').replace(/实习\s*[/／]\s*项目经历/g, '实习经历');
  const sections: FormSection[] = [];
  if (/基本信息|个人信息|personal information|contact information/i.test(text)) sections.push('personal');
  if (/教育经历|教育背景|教育情况|education/i.test(text)) sections.push('education');
  if (/实习经历|工作经历|work experience|employment|internship|^experience$/i.test(text)) sections.push('experience');
  if (/项目经历|项目经验|project experience|projects/i.test(text)) sections.push('projects');
  return sections.length === 1 ? sections[0] : null;
}

// 只认本模块标题或单一含义的内容，不能拿包住多种经历的外层 section 当添加目标。
function moduleSection(module: HTMLElement): FormSection | null {
  const heading = module.querySelector(':scope > :is(h1,h2,h3,h4,h5,h6,legend,[role="heading"],[class*="title" i])');
  return sectionFromText(module.getAttribute('aria-label') || heading?.textContent?.trim() || '')
    || sectionFromText((module.textContent || '').trim());
}

// 一些表单只用普通 div 排版。只接受短标题，不能借用上一张卡片里的描述。
function titledModule(element: Element): { module: HTMLElement; section: FormSection } | undefined {
  let current = element.parentElement;
  for (let depth = 0; current && current !== document.body && depth < 10; depth++, current = current.parentElement) {
    for (const child of Array.from(current.children).slice(0, 3)) {
      if (child.contains(element) || child.querySelector('input, textarea, select')) break;
      const text = child.textContent?.replace(/\s+/g, '') || '';
      if (text.length > 70 || !/^(?:基本信息|个人信息|教育情况|教育经历|教育背景|实习经历|实习[/／]项目经历|工作经历|项目经历|项目经验)/.test(text)) continue;
      const section = sectionFromText(text);
      if (section && sectionFromText(current.textContent || '') === section) return { module: current, section };
    }
  }
}

// 无语义容器时用同一行的主字段区分项目、实习和教育，不能越过混合模块。
function rowSection(element: Element): FormSection | null {
  let row = element.parentElement;
  for (let depth = 0; row && row !== document.body && depth < 9; depth++, row = row.parentElement) {
    if (row.matches('section, fieldset, [role=group]') && moduleSection(row)) break;
    const fields = row.querySelectorAll('input:not([type="hidden"]), textarea, select');
    if (fields.length > 20) break;
    if (fields.length < 2) continue;
    const text = (row.textContent || '').replace(/\s+/g, '');
    const hints = [
      /项目名称/.test(text) && 'projects',
      /公司或组织名称|实习公司|公司名称|公司[*＊]|职位或职责/.test(text) && 'experience',
      /学校名称|学校全称|所在院系/.test(text) && 'education',
    ].filter(Boolean) as FormSection[];
    if (hints.length) return hints.length === 1 ? hints[0] : null;
  }
  return null;
}

export function getElementSection(element: Element): FormSection | null {
  const row = rowSection(element);
  if (row) return row;
  let module = element.closest<HTMLElement>(moduleSelector);
  while (module) {
    const section = moduleSection(module);
    if (section) return section;
    module = module.parentElement?.closest<HTMLElement>(moduleSelector) ?? null;
  }
  return titledModule(element)?.section ?? null;
}

export function addControls(root: ParentNode): HTMLElement[] {
  const buttons = Array.from(root.querySelectorAll<HTMLElement>('button, [role="button"]'));
  // 非按钮入口仅接受明确的新增经历文本，不能触碰导航、附件或提交。
  if (typeof location !== 'undefined' && location.hostname === 'zhaopin.meituan.com') {
    const entries = root.querySelectorAll<HTMLElement>('span, div, a:not([href]), p');
    for (const entry of Array.from(entries)) {
      if (entry.closest('button, [role="button"], a[href], [contenteditable]') || entry.childElementCount > 2) continue;
      const label = (entry.textContent || '').replace(/[\s\uE000-\uF8FF]/g, '');
      if (/^添加(?:项目经历|工作\/实习经历|教育经历)$/.test(label)
        && !entry.querySelector('input, textarea, select, button') && entry.getClientRects().length) buttons.unshift(entry);
    }
  }
  return buttons;
}

export function mihoyoListSection(module: HTMLElement | null) {
  if (!isMihoyoResume() || !module?.matches('.rfe-resume-form-pc-form-list-renderer-content')) return;
  if (module.closest('#resume-form-edu')) return 'education';
  if (module.closest('#resume-form-intern')) return 'experience';
}

// 米哈游的按钮文字只有模块名称，加号由图标承载。单独的同名标题不能当作添加入口。
export function isMihoyoAddButton(button: HTMLElement, section: FormSection): boolean {
  return mihoyoListSection(button.parentElement) === section
    && button.matches('button[type="button"].rfe-resume-form-pc-form-list-renderer-add-btn:enabled')
    && !button.closest('a, [aria-disabled=true], [aria-hidden=true], [role=dialog]')
    && button.textContent?.trim() === (section === 'education' ? '教育背景' : '实习经历')
    && !!button.querySelector('[data-icon=plus]')
    && button.getClientRects().length > 0;
}

export function findSectionModule(section: FormSection, internship = false): HTMLElement | undefined {
  if (isMihoyoResume() && (section === 'education' || section === 'experience')) {
    if (section === 'experience' && !internship) return;
    const buttons = addControls(document).filter(button => isMihoyoAddButton(button, section));
    return buttons.length === 1 ? buttons[0].parentElement ?? undefined : undefined;
  }
  const targets = new Set<HTMLElement>();
  for (const button of addControls(document)) {
    if (!button.getClientRects().length || !/添加|新增/.test(button.textContent || '')) continue;
    const label = (button.textContent || '').replace(/[\s\uE000-\uF8FF]/g, '');
    const explicit = /^添加(项目经历|工作\/实习经历|教育经历)$/.exec(label);
    if (explicit && typeof location !== 'undefined' && location.hostname === 'zhaopin.meituan.com') {
      if (sectionFromText(explicit[1]) !== section) continue;
      let scope = button.parentElement;
      while (scope && scope !== document.body) {
        if (sectionFromText(scope.textContent || '') === section) { targets.add(scope); break; }
        scope = scope.parentElement;
      }
      continue;
    }
    const target = titledModule(button);
    if (target?.section === section) targets.add(target.module);
    let scope = button.parentElement;
    for (let depth = 0; scope && scope !== document.body && depth < 8; depth++, scope = scope.parentElement) {
      const text = (scope.textContent || '').trim();
      if (sectionFromText(text) !== section) continue;
      if (scope.querySelector('input, select, textarea') || /^(?:项目经历|项目经验|工作经历|实习经历|教育经历|教育情况)\s*(?:添加|新增)$/.test(text)) {
        targets.add(scope);
        break;
      }
    }
  }
  const candidates = targets.size ? [...targets] : Array.from(document.querySelectorAll<HTMLElement>(moduleSelector))
    .filter(module => module.getClientRects().length && moduleSection(module) === section);
  // 多个同名独立模块（如固定的本科和硕士卡片）不能确定应该在哪个模块加行。
  const inner = candidates.filter(module => !candidates.some(other => other !== module && module.contains(other)));
  if (inner.length > 1 && section === 'experience' && internship) {
    const internships = inner.filter(item => /实习经历/.test(item.textContent || ''));
    if (internships.length === 1) return internships[0];
  }
  return inner.length === 1 ? inner[0] : undefined;
}

export function getDateRangeSide(element: Element): 'start' | 'end' | undefined {
  const container = element.closest(
    '[data-form-field-id="start_end_time"], [data-form-field-name="start_end_time"], [data-form-field-i18n-name="起止时间"]',
  );
  if (!container) {
    if (!/^(?:起始日期|开始日期|结束日期|选择日期|请选择日期|在?开始时间|结束时间)$/.test(element.getAttribute('placeholder') || '')) return;
    let parent = element.parentElement;
    for (let depth = 0; parent && depth < 7; depth++, parent = parent.parentElement) {
      const pair = Array.from(parent.querySelectorAll<HTMLInputElement>('input:not([type="hidden"], [type="checkbox"], [type="radio"])'))
        .filter(input => input.getClientRects().length);
      if (pair.length < 2) continue;
      if (pair.length !== 2 || !pair.includes(element as HTMLInputElement)) return;
      const [start, end] = pair.map(input => input.placeholder.trim());
      if (/^(?:起始|在?开始)(?:日期|时间)$/.test(start) && /^结束(?:日期|时间)$/.test(end)
        || (start === end && /^(?:请)?选择日期$/.test(start) && /起止时间|在校时间|在职时间|至今|^\s*[-至]\s*$/.test(parent.textContent || ''))) {
        return pair[0] === element ? 'start' : 'end';
      }
      if (start !== end) return;
    }
    return;
  }
  const inputs = Array.from(container.querySelectorAll('input:not([type="hidden"]), textarea, select'))
    .filter(input => input.getClientRects().length)
    .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  if (inputs.length !== 2 || !inputs.includes(element)) return;
  return inputs[0] === element ? 'start' : 'end';
}

// 以同一行里的字段为一个整体。即使 input 直接放在行容器里，也不能跨过重复的行。
export function findLogicalFormBlock(
  element: FormControl,
  controls: FormControl[],
  identities: Map<FormControl, string>,
): HTMLElement {
  let current = element.parentElement;
  let best = current || document.body;
  for (let depth = 0; current && current !== document.body && depth < 8; depth++, current = current.parentElement) {
    const members = controls.filter(input => current?.contains(input));
    if (members.length > 14) break;
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const member of members) {
      const key = identities.get(member);
      if (!key) continue;
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
    }
    if (duplicates.size > 1 || ['company', 'projectName', 'school'].some(key => duplicates.has(key))) break;
    if (members.length >= 2 && (
      current.matches('fieldset, [role="group"], [role="radiogroup"], [class*=row], [class*=entry], [class*=record]')
      || (current.textContent || '').replace(/\s+/g, '').length <= 600
    )) best = current;
  }
  return best;
}
