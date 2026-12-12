import assert from 'node:assert/strict';
import test from 'node:test';
import { FormFiller } from './formFiller.ts';
import { inspectResumeInputs } from './resumeUpload.ts';

const resume = {
  fileName: '测试.PDF', fileType: 'pdf', fileData: 'data:application/pdf;base64,QUJD', uploadDate: '',
};

function field(label: string, name = 'attachment', accept = ''): HTMLInputElement {
  return {
    name, accept, id: '', type: 'file', isConnected: true, files: [], value: '',
    labels: label ? [{ textContent: label }] : [],
    getRootNode: () => ({}), getAttribute: () => null, matches: () => false,
  } as unknown as HTMLInputElement;
}

test('仅选择明确的简历框，同页其他附件即使支持 PDF 也保持不变', () => {
  const target = field('个人简历', 'attachment', '.docx, .pdf');
  const others = [
    field('成绩单附件', 'transcript_attachment', '.pdf'),
    field('附件'), field(''), field('', 'cvv'), field('简历照片'), field('作品集', 'resume'),
    field('除简历外的材料'),
  ];
  assert.deepEqual(inspectResumeInputs([target, ...others], resume), { count: 1, input: target });
  for (const input of others) assert.equal(inspectResumeInputs([input], resume).count, 0);
});

test('多个简历框不能猜测语言版本，手动选了一份也不能自动填另一份', () => {
  const chinese = field('中文简历');
  const english = field('English CV');
  assert.deepEqual(inspectResumeInputs([chinese, english], resume), { count: 2, input: undefined });
  Object.assign(chinese, { files: [new File(['manual'], '中文.pdf')] });
  assert.deepEqual(inspectResumeInputs([chinese, english], resume), { count: 2, input: undefined });
  assert.deepEqual(inspectResumeInputs([chinese], resume), { count: 1, input: undefined });
});

test('检查控件可用性、扩展名和 MIME，并兼容不带 data URL 的旧简历', () => {
  const input = field('', 'resumeFile', 'application/PDF');
  assert.equal(inspectResumeInputs([input], { ...resume, fileData: 'QUJD' }).input, input);
  const labeled = field('Résumé');
  assert.equal(inspectResumeInputs([labeled], resume).input, labeled);
  for (const overrides of [
    { accept: '.jpg, image/*' }, { accept: '.docx, application/msword' },
    { isConnected: false }, { matches: () => true }, { webkitdirectory: true },
  ]) {
    assert.equal(inspectResumeInputs([Object.assign(field('Résumé'), overrides)], resume).input, undefined);
  }
});

test('预览后手选文件，写入时再次检查，不覆盖也不触发 change', async () => {
  const input = field('简历附件');
  assert.equal(inspectResumeInputs([input], resume).input, input);
  const saved = new File(['manual'], '手动选择.pdf');
  let events = 0;
  Object.assign(input, { files: [saved], dispatchEvent: () => { events++; } });
  assert.equal(inspectResumeInputs([input], resume).input, undefined);
  await assert.rejects(new FormFiller().uploadResume(input, resume), /简历控件/);
  assert.equal(input.files?.[0], saved);
  assert.equal(events, 0);
});
