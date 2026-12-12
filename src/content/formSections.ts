import type { FormControl } from './controlSemantics';

export type FormSection = 'personal' | 'education' | 'experience' | 'projects';

const moduleSelector = [
  '[class*=applyFormModuleWrapper]', '[class*=module i]', '[class*=card i]',
  '[class*=list i]', 'section', 'fieldset', '[role="group"]',
].join(',');

function sectionFromText(text: string): FormSection | null {
  const sections: FormSection[] = [];
  if (/基本信息|个人信息|personal information|contact information/i.test(text)) sections.push('personal');
  if (/教育经历|教育背景|education/i.test(text)) sections.push('education');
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

export function getElementSection(element: Element): FormSection | null {
  let module = element.closest<HTMLElement>(moduleSelector);
  while (module) {
    const section = moduleSection(module);
    if (section) return section;
    module = module.parentElement?.closest<HTMLElement>(moduleSelector) ?? null;
  }
  return null;
}

export function findSectionModule(section: FormSection): HTMLElement | undefined {
  const modules = Array.from(document.querySelectorAll<HTMLElement>(moduleSelector))
    .filter(module => module.getClientRects().length && moduleSection(module) === section);
  // 多个同名独立模块（如固定的本科和硕士卡片）不能确定应该在哪个模块加行。
  const inner = modules.filter(module => !modules.some(other => other !== module && module.contains(other)));
  return inner.length === 1 ? inner[0] : undefined;
}

export function getDateRangeSide(element: Element): 'start' | 'end' | undefined {
  const container = element.closest(
    '[data-form-field-id="start_end_time"], [data-form-field-name="start_end_time"], [data-form-field-i18n-name="起止时间"]',
  );
  if (!container) return;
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
