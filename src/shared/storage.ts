import type {
  ApplicationRecord,
  BackupData,
  SettingsData,
  SyncMetadata,
  UserProfile,
  WebDAVConfig,
} from './types';
import type { LLMConfig } from '../services/llm/types';
import { normalizeApplicationRecords } from './applicationRecords.ts';
import { normalizeWebDAVServerUrl } from '../services/webdav.ts';
import { normalizeStudyCheckIns, type StudyCheckIn } from './studyCheckIns.ts';
import { normalizeEducationDegrees, normalizeResumeLibrary } from './resumes.ts';
import { normalizeBirthDateValue, normalizePoliticalStatusValue } from './personal.ts';

export const STORAGE_KEYS = {
  USER_PROFILE: 'userProfile',
  SETTINGS: 'settings',
  LLM_CONFIG: 'llmConfig',
  WEBDAV_CONFIG: 'webdavConfig',
  SYNC_METADATA: 'syncMetadata',
  APPLICATION_RECORDS: 'applicationRecords',
  STUDY_CHECKINS: 'studyCheckIns',
} as const;

export function normalizeUserProfile(profile: UserProfile): UserProfile {
  return {
    ...profile,
    personal: {
      ...(profile.personal || {}),
      ...(profile.personal?.politicalStatus
        ? { politicalStatus: normalizePoliticalStatusValue(profile.personal.politicalStatus) }
        : {}),
      ...(profile.personal?.birthDate
        ? { birthDate: normalizeBirthDateValue(profile.personal.birthDate) }
        : {}),
    },
    customInformation: profile.customInformation || [],
    education: (profile.education || []).map(education => ({
      ...education,
      college: education.college || '',
      educationType: education.educationType || '',
      majorCategory: education.majorCategory || '',
      ...normalizeEducationDegrees(education),
    })),
    experience: profile.experience || [],
    projects: profile.projects || [],
    skills: profile.skills || [],
    certifications: profile.certifications || [],
    resumes: normalizeResumeLibrary(profile),
  } as UserProfile;
}

export class StorageService {
  // 获取用户资料
  static async getUserProfile(): Promise<UserProfile | null> {
    try {
      const result = await chrome.storage.local.get(STORAGE_KEYS.USER_PROFILE);
      const profile = (result[STORAGE_KEYS.USER_PROFILE] as UserProfile) || null;
      return profile ? normalizeUserProfile(profile) : null;
    } catch (error) {
      console.error('Failed to get user profile:', error);
      return null;
    }
  }

  // 保存用户资料
  static async saveUserProfile(profile: UserProfile): Promise<boolean> {
    try {
      await chrome.storage.local.set({
        [STORAGE_KEYS.USER_PROFILE]: profile
      });
      return true;
    } catch (error) {
      console.error('Failed to save user profile:', error);
      return false;
    }
  }

  // 更新部分用户资料
  static async updateUserProfile(updates: Partial<UserProfile>): Promise<boolean> {
    try {
      const currentProfile = await this.getUserProfile();
      if (!currentProfile) {
        return false;
      }

      const updatedProfile = {
        ...currentProfile,
        ...updates
      };

      return await this.saveUserProfile(updatedProfile);
    } catch (error) {
      console.error('Failed to update user profile:', error);
      return false;
    }
  }

  // 清除所有数据
  static async clearAll(): Promise<boolean> {
    try {
      await chrome.storage.local.clear();
      return true;
    } catch (error) {
      console.error('Failed to clear storage:', error);
      return false;
    }
  }

  // 获取存储使用情况
  static async getStorageUsage(): Promise<{ used: number; quota: number }> {
    try {
      const bytesInUse = await chrome.storage.local.getBytesInUse();
      return {
        used: bytesInUse,
        quota: chrome.storage.local.QUOTA_BYTES
      };
    } catch (error) {
      console.error('Failed to get storage usage:', error);
      return { used: 0, quota: 0 };
    }
  }

  // 获取 LLM 配置
  static async getLLMConfig(): Promise<LLMConfig | null> {
    try {
      const result = await chrome.storage.local.get(STORAGE_KEYS.LLM_CONFIG);
      return (result[STORAGE_KEYS.LLM_CONFIG] as LLMConfig) || null;
    } catch {
      return null;
    }
  }

  // 保存 LLM 配置
  static async saveLLMConfig(config: LLMConfig): Promise<boolean> {
    try {
      await chrome.storage.local.set({
        [STORAGE_KEYS.LLM_CONFIG]: config,
      });
      return true;
    } catch {
      return false;
    }
  }

  static async getSettings(): Promise<SettingsData | null> {
    const result = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    return (result[STORAGE_KEYS.SETTINGS] as SettingsData) || null;
  }

  static async saveSettings(settings: SettingsData): Promise<void> {
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: settings });
  }

  static async getBackupData(): Promise<BackupData> {
    const result = await chrome.storage.local.get([
      STORAGE_KEYS.USER_PROFILE,
      STORAGE_KEYS.LLM_CONFIG,
      STORAGE_KEYS.SETTINGS,
      STORAGE_KEYS.APPLICATION_RECORDS,
      STORAGE_KEYS.STUDY_CHECKINS,
    ]);
    const profile = (result[STORAGE_KEYS.USER_PROFILE] as UserProfile | undefined) || null;
    return {
      userProfile: profile ? normalizeUserProfile(profile) : null,
      llmConfig: (result[STORAGE_KEYS.LLM_CONFIG] as LLMConfig | undefined) || null,
      settings: (result[STORAGE_KEYS.SETTINGS] as SettingsData | undefined) || null,
      applicationRecords: normalizeApplicationRecords(
        result[STORAGE_KEYS.APPLICATION_RECORDS] as ApplicationRecord[] | undefined,
      ),
      studyCheckIns: normalizeStudyCheckIns(result[STORAGE_KEYS.STUDY_CHECKINS]),
    };
  }

  static async replaceBusinessData(data: BackupData, webdavConfig?: WebDAVConfig | null): Promise<void> {
    await this.writeBusinessData(data, { llmConfig: data.llmConfig, webdavConfig });
  }

  static async applyRemoteBusinessData(data: BackupData): Promise<void> {
    // 旧同步文件也可能带密钥或模型服务地址。整个配置留在本机，不读写本地凭据。
    await this.writeBusinessData(data);
  }

  private static async writeBusinessData(
    data: BackupData,
    credentials?: { llmConfig: LLMConfig | null; webdavConfig?: WebDAVConfig | null },
  ): Promise<void> {
    const values: Record<string, unknown> = {};
    const removals: string[] = [];
    const entries = [
      [STORAGE_KEYS.USER_PROFILE, data.userProfile],
      [STORAGE_KEYS.LLM_CONFIG, credentials?.llmConfig],
      [STORAGE_KEYS.WEBDAV_CONFIG, credentials?.webdavConfig],
      [STORAGE_KEYS.SETTINGS, data.settings],
    ] as const;

    for (const [key, value] of entries) {
      if (value === undefined) continue;
      if (value === null) removals.push(key);
      else values[key] = value;
    }

    if (Object.hasOwn(data, 'applicationRecords')) {
      if (data.applicationRecords === null) removals.push(STORAGE_KEYS.APPLICATION_RECORDS);
      else values[STORAGE_KEYS.APPLICATION_RECORDS] = normalizeApplicationRecords(data.applicationRecords);
    }

    if (Object.hasOwn(data, 'studyCheckIns')) {
      if (data.studyCheckIns === null) removals.push(STORAGE_KEYS.STUDY_CHECKINS);
      else values[STORAGE_KEYS.STUDY_CHECKINS] = normalizeStudyCheckIns(data.studyCheckIns);
    }

    if (Object.keys(values).length > 0) await chrome.storage.local.set(values);
    if (removals.length > 0) await chrome.storage.local.remove(removals);
  }

  static async getWebDAVConfig(): Promise<WebDAVConfig | null> {
    const result = await chrome.storage.local.get(STORAGE_KEYS.WEBDAV_CONFIG);
    const stored = result[STORAGE_KEYS.WEBDAV_CONFIG] as
      | WebDAVConfig
      | { enabled: boolean; fileUrl?: string; username: string; password: string }
      | undefined;
    if (!stored) return null;

    const rawUrl = 'serverUrl' in stored ? stored.serverUrl : stored.fileUrl;
    if (!rawUrl) return { ...stored, serverUrl: '' };
    return {
      enabled: stored.enabled,
      serverUrl: normalizeWebDAVServerUrl(rawUrl),
      username: stored.username,
      password: stored.password,
    };
  }

  static async saveWebDAVConfig(config: WebDAVConfig): Promise<void> {
    await chrome.storage.local.set({ [STORAGE_KEYS.WEBDAV_CONFIG]: config });
  }

  static async getSyncMetadata(): Promise<SyncMetadata> {
    const result = await chrome.storage.local.get(STORAGE_KEYS.SYNC_METADATA);
    return (result[STORAGE_KEYS.SYNC_METADATA] as SyncMetadata) || { status: 'idle' };
  }

  static async saveSyncMetadata(metadata: SyncMetadata): Promise<void> {
    await chrome.storage.local.set({ [STORAGE_KEYS.SYNC_METADATA]: metadata });
  }

  static async getApplicationRecords(): Promise<ApplicationRecord[]> {
    const result = await chrome.storage.local.get(STORAGE_KEYS.APPLICATION_RECORDS);
    return normalizeApplicationRecords(result[STORAGE_KEYS.APPLICATION_RECORDS] as ApplicationRecord[] | undefined);
  }

  static async saveApplicationRecords(records: ApplicationRecord[]): Promise<void> {
    await chrome.storage.local.set({
      [STORAGE_KEYS.APPLICATION_RECORDS]: normalizeApplicationRecords(records),
    });
  }

  static async getStudyCheckIns(): Promise<StudyCheckIn[]> {
    const result = await chrome.storage.local.get(STORAGE_KEYS.STUDY_CHECKINS);
    return normalizeStudyCheckIns(result[STORAGE_KEYS.STUDY_CHECKINS]);
  }

  static async saveStudyCheckIns(checkIns: StudyCheckIn[]): Promise<void> {
    await chrome.storage.local.set({
      [STORAGE_KEYS.STUDY_CHECKINS]: normalizeStudyCheckIns(checkIns),
    });
  }

  static async createApplicationRecord(record: ApplicationRecord): Promise<void> {
    const records = await this.getApplicationRecords();
    await this.saveApplicationRecords([...records, record]);
  }

  static async updateApplicationRecord(record: ApplicationRecord): Promise<void> {
    const records = await this.getApplicationRecords();
    await this.saveApplicationRecords(records.map(existingRecord => (
      existingRecord.id === record.id ? record : existingRecord
    )));
  }

  static async deleteApplicationRecord(id: string): Promise<void> {
    const records = await this.getApplicationRecords();
    await this.saveApplicationRecords(records.filter(record => record.id !== id));
  }
}
