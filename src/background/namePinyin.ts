import { pinyin, polyphonic } from 'pinyin-pro';
import { resolveResumeSelection } from '../shared/resumes.ts';
import type { UserProfile } from '../shared/types';

// 字典只在扩展后台加载。推导结果仅供本次填写，不写回资料或改动所选快照。
export function withNamePinyin(profile: UserProfile, resumeId?: string | null): UserProfile {
  const source = resolveResumeSelection(profile, resumeId)?.parsedProfile?.personal;
  const personal = profile.personal;
  const name = personal.name?.trim() || source?.name?.trim() || '';
  if (!/^[\u4e00-\u9fff]{2,4}$/.test(name) || (personal.lastNamePinyin && personal.firstNamePinyin)) return profile;
  const compound = /^(欧阳|司马|上官|诸葛|夏侯|东方|皇甫|尉迟|公孙|慕容|令狐|宇文|司徒|司空|南宫|长孙|独孤|闾丘|轩辕|闻人|澹台|公羊|西门|东郭|百里|端木)/.test(name);
  const split = compound ? 2 : 1;
  if (name.length <= split || name.length - split > 2) return profile;
  const words = pinyin(name, { type: 'array', toneType: 'none', surname: 'head' });
  if (words.length !== name.length || words.some(word => !/^[a-z]+$/.test(word))) return profile;

  // 多音字只在邮箱用户名也能印证完整读音时使用。不能仅从邮箱猜姓名。
  const local = (personal.email || source?.email || '').split('@')[0].toLowerCase().replace(/[._\d-]/g, '');
  const last = words.slice(0, split).join('');
  const first = words.slice(split).join('');
  if (local !== last + first && local !== first + last
    && polyphonic(name, { type: 'array', toneType: 'none' }).some(readings => readings.length > 1)) return profile;
  const lastKnown = personal.lastNamePinyin || source?.lastNamePinyin;
  const firstKnown = personal.firstNamePinyin || source?.firstNamePinyin;
  if ((lastKnown && lastKnown.toLowerCase() !== last) || (firstKnown && firstKnown.toLowerCase() !== first)) return profile;
  return {
    ...profile,
    personal: {
      ...personal,
      lastNamePinyin: lastKnown || last[0].toUpperCase() + last.slice(1),
      firstNamePinyin: firstKnown || first[0].toUpperCase() + first.slice(1),
    },
  };
}
