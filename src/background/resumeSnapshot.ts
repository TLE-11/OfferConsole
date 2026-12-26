import { isStructuredType, parseResumeJSON } from '../parsers/jsonParser.ts';
import { buildProfileForResume, resolveResumeSelection } from '../shared/resumes.ts';
import type { ParsedResumeData, UserProfile } from '../shared/types.ts';
import { NLPHelper } from '../utils/nlpHelper.ts';

export function parseStoredResumeText(fileType: string, text: string) {
  return isStructuredType(fileType) ? parseResumeJSON(text) : NLPHelper.parseResumeText(text);
}

// 旧规则和模型生成的快照可能缺少这三项。只在本次响应中补当前版本，不改动原始资料。
export function withMihoyoResumeDetails(profile: UserProfile, resumeId?: string | null): UserProfile {
  const selected = resolveResumeSelection(profile, resumeId);
  const snapshot = selected?.parsedProfile;
  if (!snapshot || !selected?.parsedText?.trim()) return profile;

  // 复用填写时的主页优先级，保留手填主页，排除其他版本遗留的链接。
  const missing = (['homepage', 'jobDirection', 'availability'] as const).filter(key => {
    if (snapshot.personal[key]?.trim()) return false;
    return key !== 'homepage' || !profile.personal.homepage?.trim()
      || !buildProfileForResume(profile, resumeId).personal.homepage?.trim();
  });
  if (!missing.length) return profile;

  let parsed: ParsedResumeData['personal'];
  try {
    parsed = parseStoredResumeText(selected.fileType, selected.parsedText).personal;
  } catch {
    // 解析失败仍使用原快照，不记录可能含有个人信息的原文或错误。
    return profile;
  }
  const personal = { ...snapshot.personal };
  let changed = false;
  for (const key of missing) {
    const value = parsed?.[key]?.trim();
    if (!value) continue;
    personal[key] = value;
    changed = true;
  }
  if (!changed) return profile;
  const updated = { ...selected, parsedProfile: { ...snapshot, personal } };
  return { ...profile, resumes: (profile.resumes ?? [selected]).map(item => item === selected ? updated : item) };
}
