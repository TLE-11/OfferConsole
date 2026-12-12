import { MIME_TYPES } from '../shared/constants';
import type { ResumeInfo } from '../shared/types';

const resumeLabel = /简历|履历|(?:^|[^a-z])(?:r[eé]sum[eé]|cv|curriculum vitae)(?![a-z])/i;
const otherDocument = /成绩|证明|证件|证书|照片|头像|作品|求职信|推荐信|身份证|其他附件|非简历|简历以外|除简历|transcript|certificate|photo|avatar|portfolio|cover[ _-]*letter|passport/i;

// 只读控件自身和明确关联的标签。通用字段匹配器还会读取附近文字，容易借用相邻简历框的标题。
function isResumeField(input: HTMLInputElement): boolean {
  const root = input.getRootNode() as Document | ShadowRoot;
  const labelIds = input.getAttribute('aria-labelledby')?.split(/\s+/) || [];
  const label = [
    ...Array.from(input.labels || [], item => item.textContent),
    ...labelIds.map(id => root.getElementById(id)?.textContent),
    input.getAttribute('aria-label'),
    input.getAttribute('data-form-field-i18n-name'),
  ].filter(Boolean).join(' ').trim();
  const names = [input.name, input.id, input.getAttribute('data-form-field-name') || ''];
  if (otherDocument.test([label, ...names].join(' '))) return false;
  if (label) return resumeLabel.test(label);
  return names.some(name => /^(?:upload|personal|my)?(?:简历|resume|cv)(?:attachment|upload|file|input)*$/i
    .test(name.replace(/[_ -]/g, '')));
}

export function resumeMimeType(resume: ResumeInfo): string {
  const mime = /^data:([^;,]+)/i.exec(resume.fileData)?.[1].toLowerCase();
  return mime && mime !== 'application/octet-stream' ? mime : MIME_TYPES[resume.fileType] || 'application/octet-stream';
}

function acceptsResume(input: HTMLInputElement, resume: ResumeInfo): boolean {
  if (!input.accept.trim()) return true;
  const mime = resumeMimeType(resume);
  return input.accept.toLowerCase().split(',').some(part => {
    const token = part.trim();
    if (token.startsWith('.')) return resume.fileName.toLowerCase().endsWith(token);
    return token === mime || token === '*/*' || token === mime.split('/')[0] + '/*';
  });
}

export function canSelectResume(input: HTMLInputElement, resume: ResumeInfo): boolean {
  return input.type === 'file' && input.isConnected && !input.matches(':disabled, [aria-disabled="true"]')
    && !input.webkitdirectory && !input.value && input.files?.length === 0
    && isResumeField(input) && acceptsResume(input, resume);
}

export function inspectResumeInputs(inputs: HTMLInputElement[], resume: ResumeInfo) {
  // 多份简历框可能分别要求中英文版本，不能按是否为空来猜要写哪一份。
  const candidates = inputs.filter(input => input.isConnected && isResumeField(input));
  return {
    count: candidates.length,
    input: candidates.length === 1 && canSelectResume(candidates[0], resume) ? candidates[0] : undefined,
  };
}
