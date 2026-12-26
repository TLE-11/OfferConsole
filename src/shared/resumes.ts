import type {
  EducationInfo,
  ExperienceInfo,
  ParsedResumeData,
  ProjectInfo,
  ResumeInfo,
  ResumeProfileSnapshot,
  ResumeVariant,
  UserProfile,
} from './types.ts';
import { areEquivalentDates } from '../utils/dateValue.ts';
import { normalizeBirthDateValue, normalizePoliticalStatusValue } from './personal.ts';

export const LEGACY_RESUME_ID = 'legacy-resume';

export function createResumeVariant(
  resume: ResumeInfo,
  options: { id: string; category?: string; parsedProfile?: ResumeProfileSnapshot },
): ResumeVariant {
  return {
    ...resume,
    id: options.id,
    category: options.category?.trim() || '未分类',
    // fileName 始终直接继承浏览器提供的原文件名，不使用分类名改写。
    fileName: resume.fileName,
    ...(options.parsedProfile ? { parsedProfile: options.parsedProfile } : {}),
  };
}

function normalizeEducation(
  value: Partial<EducationInfo>,
  index: number,
): EducationInfo {
  return {
    id: value.id || `resume-edu-${index + 1}`,
    school: value.school || '',
    ...(value.schoolAddress ? { schoolAddress: value.schoolAddress } : {}),
    college: value.college || '',
    educationType: value.educationType || '',
    major: value.major || '',
    majorCategory: value.majorCategory || '',
    ...normalizeEducationDegrees(value),
    startDate: value.startDate || '',
    endDate: value.endDate || '',
    gpa: value.gpa || '',
    ranking: value.ranking || '',
  };
}

export function normalizeEducationDegrees(value: Partial<EducationInfo>) {
  // 旧资料可能把“工学学士”等学位存在 degree 里。只有学历层次时不能推断已获得相应学位。
  const raw = value.degree?.trim() || '';
  return {
    degree: normalizeEducationLevel(raw),
    academicDegree: value.academicDegree || (/(?:学士|硕士|博士)$/.test(raw) ? raw : ''),
  };
}

function normalizeEducationLevel(degree?: string): string {
  const value = degree || '';
  if (/博士/.test(value) && !/博士后/.test(value)) return '博士研究生';
  if (/硕士|研究生|MBA|EMBA/i.test(value)) return '硕士研究生';
  if (/本科|学士/.test(value)) return '本科';
  return value;
}

function sameEducation(left: EducationInfo, right: EducationInfo): boolean {
  const school = normalizeRecordKeyPart(left.school);
  if (!school || school !== normalizeRecordKeyPart(right.school)) return false;
  const level = normalizeEducationLevel(left.degree);
  const otherLevel = normalizeEducationLevel(right.degree);
  if (level && otherLevel && level !== otherLevel) return false;
  const major = normalizeRecordKeyPart(left.major);
  const otherMajor = normalizeRecordKeyPart(right.major);
  if (major && otherMajor && major !== otherMajor) return false;
  return compatibleDates(left, right);
}

function mergeEducationWithFallback(
  selectedEducation: EducationInfo[],
  profile: UserProfile,
  otherResumes: ResumeVariant[],
): EducationInfo[] {
  if (profile.resumeSourceRemoved) return selectedEducation;
  const oldEducation = otherResumes.flatMap(resume => resume.parsedProfile?.education || []);
  return selectedEducation.map(selected => {
    // 同校同学历也会有不同专业、校区和就读时间。要求双向唯一，不按顺序占用旧记录。
    const matches = profile.education.filter(item => sameEducation(selected, item));
    if (matches.length !== 1) return selected;
    const [fallback] = matches;
    if (selectedEducation.filter(row => sameEducation(row, fallback)).length !== 1) return selected;
    return supplementRecord(selected, fallback, oldEducation.filter(row => sameEducation(row, fallback)));
  });
}

function supplementRecord<T extends { id: string }>(selected: T, fallback: T, otherVersions: T[] = []): T {
  const merged = { ...selected };
  for (const key of Object.keys(fallback) as Array<keyof T>) {
    const value = selected[key];
    if (typeof value === 'string' && value.trim()) continue;
    // 旧快照留在默认资料里的原值不属于手动补录。
    if (!otherVersions.some(other => other[key] === fallback[key])) merged[key] = fallback[key];
  }
  return merged;
}

function hasRecordContent<T extends { id: string }>(record: T): boolean {
  return Object.entries(record).some(
    ([key, value]) => key !== 'id' && typeof value === 'string' && value.trim(),
  );
}

function normalizeRecordKeyPart(value: string | undefined): string {
  return (value || '').trim().toLowerCase().replace(/\s+/g, '');
}

function sameExperience(left: ExperienceInfo, right: ExperienceInfo): boolean {
  const company = normalizeRecordKeyPart(left.company);
  const position = normalizeRecordKeyPart(left.position);
  if (!company || !position || company !== normalizeRecordKeyPart(right.company)
    || position !== normalizeRecordKeyPart(right.position)) return false;

  return compatibleDates(left, right);
}

// 已知的任一端冲突就不借用另一段的资料，允许年月格式差异。
function compatibleDates(left: EducationInfo | ExperienceInfo, right: EducationInfo | ExperienceInfo): boolean {
  return (['startDate', 'endDate'] as const).every(key => {
    const a = left[key]?.trim();
    const b = right[key]?.trim();
    return !a || !b || a === b || areEquivalentDates(a, b);
  });
}

function mergeExperiences(
  selected: ExperienceInfo[],
  profile: UserProfile,
  otherResumes: ResumeVariant[],
): ExperienceInfo[] {
  if (profile.resumeSourceRemoved) return selected;
  const fallback = profile.experience;
  const otherJobs = otherResumes.flatMap(resume => resume.parsedProfile?.experience || []);
  const used = new Set<ExperienceInfo>();
  const merged = selected.map(row => {
    const matches = fallback.filter(item => sameExperience(row, item));
    if (matches.length !== 1) return row;
    const [match] = matches;
    if (selected.filter(item => sameExperience(item, match)).length !== 1) return row;
    used.add(match);
    return supplementRecord(row, match, otherJobs.filter(item => sameExperience(item, match)));
  });

  // 兼容旧的单简历残缺解析：只读到了公司和职位，且每条都能在设置中唯一对应。
  if (!otherResumes.length && selected.length && used.size === selected.length
    && selected.every(row => !row.startDate && !row.endDate && !row.description)) {
    return [...merged, ...fallback.filter(row => !used.has(row))];
  }
  return merged;
}

function normalizeResumeProfileSnapshot(snapshot: ResumeProfileSnapshot): ResumeProfileSnapshot {
  return {
    personal: {
      ...snapshot.personal,
      ...(snapshot.personal.politicalStatus
        ? { politicalStatus: normalizePoliticalStatusValue(snapshot.personal.politicalStatus) }
        : {}),
      ...(snapshot.personal.birthDate
        ? { birthDate: normalizeBirthDateValue(snapshot.personal.birthDate) }
        : {}),
    },
    education: (snapshot.education || []).map(normalizeEducation),
    experience: (snapshot.experience || []).map(normalizeExperience),
    projects: (snapshot.projects || []).map(normalizeProject),
    skills: [...(snapshot.skills || [])],
  };
}

function normalizeExperience(
  value: Partial<ExperienceInfo>,
  index: number,
): ExperienceInfo {
  return {
    id: value.id || `resume-exp-${index + 1}`,
    company: value.company || '',
    ...(value.industry ? { industry: value.industry } : {}),
    ...(value.workLocation ? { workLocation: value.workLocation } : {}),
    position: value.position || '',
    startDate: value.startDate || '',
    endDate: value.endDate || '',
    description: value.description || '',
    achievements: value.achievements || '',
  };
}

function normalizeProject(
  value: Partial<ProjectInfo>,
  index: number,
): ProjectInfo {
  return {
    id: value.id || `resume-project-${index + 1}`,
    name: value.name || '',
    role: value.role || '',
    startDate: value.startDate || '',
    endDate: value.endDate || '',
    description: value.description || '',
    achievements: value.achievements || '',
    technologies: value.technologies || '',
  };
}

export function createResumeProfileSnapshot(parsed: ParsedResumeData): ResumeProfileSnapshot {
  return normalizeResumeProfileSnapshot({
    personal: { ...(parsed.personal || {}) },
    education: (parsed.education || []).map(normalizeEducation),
    experience: (parsed.experience || []).map(normalizeExperience),
    projects: (parsed.projects || []).map(normalizeProject),
    skills: [...(parsed.skills || [])],
  });
}

export function getResumeLibrary(profile: Pick<UserProfile, 'resume' | 'resumes'>): ResumeVariant[] {
  // 显式空数组表示用户已经删除全部简历，不能再从旧版 resume 字段复活。
  if (profile.resumes !== undefined) return profile.resumes;
  return profile.resume?.fileData
    ? [{ ...profile.resume, id: LEGACY_RESUME_ID, category: '默认简历' }]
    : [];
}

/** 同一个原文件再次添加时更新原条目，避免重复出现两份完全相同的简历。 */
export function upsertResumeVariant(
  library: ResumeVariant[],
  incoming: ResumeVariant,
): ResumeVariant[] {
  const existingIndex = library.findIndex(item => (
    item.fileName === incoming.fileName && item.fileData === incoming.fileData
  ));
  if (existingIndex < 0) return [...library, incoming];

  const next = [...library];
  next[existingIndex] = { ...incoming, id: library[existingIndex].id };
  return next;
}

export function removeResumeVariant(profile: UserProfile, id: string): UserProfile {
  const removed = (profile.resumes || []).find(item => item.id === id);
  if (!removed) return profile;
  const resumes = (profile.resumes || []).filter(item => item.id !== id);
  const legacyWasRemoved = profile.resume?.fileData === removed.fileData
    && profile.resume?.fileName === removed.fileName;
  return {
    ...profile,
    resumes,
    resume: legacyWasRemoved ? resumes[0] : profile.resume,
    // 保留设置页的原值，但新默认文件不能继承已删除文件的经历。旧库可能没有兼容字段。
    ...(legacyWasRemoved || !profile.resume ? { resumeSourceRemoved: true } : {}),
  };
}

export function resolveResumeSelection(
  profile: Pick<UserProfile, 'resume' | 'resumes'>,
  resumeId: string | null | undefined,
): ResumeVariant | undefined {
  if (resumeId === null) return undefined;
  const library = getResumeLibrary(profile);
  if (resumeId !== undefined) return library.find(resume => resume.id === resumeId);
  // 兼容字段可能只有原文件，迁移或重新解析的快照以简历库为准。
  const legacy = profile.resume;
  if (!legacy) return library[0];
  return library.find(item => item.fileName === legacy.fileName && item.fileData === legacy.fileData);
}

// 多版本库中尚未解析的文件也要隔离旧答案，不能因为缺少快照跳过隔离。
export function usesResumeSnapshot(profile: UserProfile): boolean {
  return !!(profile.resume && 'parsedProfile' in profile.resume && profile.resume.parsedProfile)
    || (profile.resumes?.length ?? 0) > 1 || !!profile.resumeSourceRemoved;
}

/**
 * 使用所选简历的独立解析结果生成本次填写资料。
 * 基本信息以用户手动维护的全局资料为准，简历解析结果只补齐空白项；
 * 多版本的经历、项目、技能和评价独立。单简历未识别到经历及项目时保留设置页兜底。
 */
export function buildProfileForResume(
  profile: UserProfile,
  resumeId: string | null | undefined,
): UserProfile {
  // 求职方向和到岗时间随简历版本变化，不能用旧简历留在全局资料里的值兜底。
  const defaults = { ...profile.personal };
  delete defaults.jobDirection;
  delete defaults.availability;
  const selected = resolveResumeSelection(profile, resumeId);
  if (!selected && resumeId == null) return { ...profile, personal: defaults };
  const otherResumes = getResumeLibrary(profile).filter(item => item.id !== selected?.id);
  const useSingleResumeDefaults = !!selected && !otherResumes.length && !profile.resumeSourceRemoved;
  if (useSingleResumeDefaults && !selected?.parsedProfile) return { ...profile, personal: defaults };

  // 选中的版本未解析或已删除时，不能偷偷换成默认简历的经历。
  const snapshot = selected?.parsedProfile ?? createResumeProfileSnapshot({ rawText: '' });
  const experience = snapshot.experience.filter(hasRecordContent);
  const projects = snapshot.projects.filter(hasRecordContent);
  const allowFallback = useSingleResumeDefaults && !experience.length && !projects.length;
  const parsedPersonal = Object.fromEntries(
    Object.entries(snapshot.personal)
      .filter(([, value]) => typeof value === 'string' && value.trim()),
  );
  const globalPersonal = Object.fromEntries(
    Object.entries(defaults)
      .filter(([key, value]) => key !== 'selfEvaluation' && typeof value === 'string' && value.trim()),
  );
  const personal = {
    ...defaults,
    selfEvaluation: allowFallback ? profile.personal.selfEvaluation : '',
    ...parsedPersonal,
    ...globalPersonal,
  };
  // 主页和作品可能面向不同岗位。保留用户手填的通用链接，隔离旧版带来的默认值。
  for (const key of ['homepage', 'portfolioUrl'] as const) {
    if (snapshot.personal[key]?.trim()) personal[key] = snapshot.personal[key];
    else if (profile.resumeSourceRemoved || otherResumes.some(r => r.parsedProfile?.personal[key] === personal[key])) {
      delete personal[key];
    }
  }
  return {
    ...profile,
    personal,
    education: useSingleResumeDefaults && !snapshot.education.length
      ? profile.education : mergeEducationWithFallback(snapshot.education, profile, otherResumes),
    experience: allowFallback ? profile.experience : mergeExperiences(experience, profile, otherResumes),
    projects: allowFallback ? profile.projects : projects,
    skills: allowFallback && !snapshot.skills.some(skill => skill.trim()) ? profile.skills : snapshot.skills,
    resume: selected,
  };
}

export function normalizeResumeLibrary(profile: Pick<UserProfile, 'resume' | 'resumes'>): ResumeVariant[] {
  return getResumeLibrary(profile).map((resume, index) => ({
    ...resume,
    id: resume.id?.trim() || `resume-${index + 1}`,
    category: resume.category?.trim() || '未分类',
    ...(resume.parsedProfile ? { parsedProfile: normalizeResumeProfileSnapshot(resume.parsedProfile) } : {}),
  }));
}
