import type {
  ApplicationRecord,
  BackupData,
  BackupDocument,
  SyncAction,
  SyncResultStatus,
  WebDAVConfig,
} from './types';
import { serializeApplicationRecordsCsv } from './applicationRecords.ts';
import { createBackupDocument, createBackupSummary, parseAndValidateBackup, serializeBackup } from './backup.ts';
import { StorageService } from './storage.ts';
import { LEGACY_RESUME_ID } from './resumes.ts';
import {
  getRemoteDocument,
  putRemoteApplicationRecordsCsv,
  putRemoteDocument,
  WebDAVError,
} from '../services/webdav.ts';

let syncQueue: Promise<unknown> = Promise.resolve();

function sortedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, sortedValue(entry)]),
    );
  }
  return value;
}

function normalizeBusinessData(data: BackupData): BackupData {
  const profile = data.userProfile;
  let userProfile = profile;
  const onlyResume = profile?.resumes?.[0];
  if (
    profile?.resumes?.length === 1
    && onlyResume?.id === LEGACY_RESUME_ID
    && profile.resume?.fileName === onlyResume.fileName
    && profile.resume?.fileData === onlyResume.fileData
  ) {
    const { resumes: _migratedLibrary, ...legacyCompatibleProfile } = profile;
    userProfile = legacyCompatibleProfile;
  }
  return {
    ...data,
    userProfile,
    applicationRecords: data.applicationRecords ?? [],
    studyCheckIns: data.studyCheckIns ?? [],
  };
}

function syncData(data: BackupData): BackupData {
  // V1 要求此字段存在。模型配置和密钥一起排除，避免把本机密钥与远端地址混用。
  return { ...data, llmConfig: null };
}

export function stableStringifyBusinessData(data: BackupData): string {
  return JSON.stringify(sortedValue(normalizeBusinessData(syncData(data))));
}

async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function sha256BusinessData(data: BackupData): Promise<string> {
  return sha256(stableStringifyBusinessData(data));
}

function legacyHash(data: BackupData): Promise<string> {
  return sha256(JSON.stringify(sortedValue(normalizeBusinessData(data))));
}

export function decideSyncAction(
  baseHash: string | undefined,
  localHash: string,
  remoteHash: string | undefined,
  remoteExists: boolean,
): SyncAction {
  if (!remoteExists) return baseHash ? 'conflict' : 'create-remote';
  if (localHash === remoteHash) return 'no-change';
  if (!baseHash) return 'conflict';
  if (remoteHash === baseHash && localHash !== baseHash) return 'upload-local';
  if (localHash === baseHash && remoteHash !== baseHash) return 'download-remote';
  return 'conflict';
}

function extensionVersion(): string {
  return chrome.runtime.getManifest().version;
}

async function setError(error: unknown, fallback: string): Promise<'error' | 'conflict'> {
  const current = await StorageService.getSyncMetadata();
  if (error instanceof WebDAVError && error.code === 'PRECONDITION_FAILED') {
    let conflict = current.conflict;
    try {
      const config = await StorageService.getWebDAVConfig();
      if (config) {
        const [localData, remote] = await Promise.all([
          StorageService.getBackupData(),
          getRemoteDocument(config),
        ]);
        const parsed = remote.exists ? parseAndValidateBackup(remote.json || '') : null;
        if (parsed?.success) {
          conflict = {
            local: createBackupSummary(createBackupDocument(syncData(localData), extensionVersion())),
            remote: createBackupSummary(parsed.document),
          };
        }
      }
    } catch {
      // 冲突状态本身优先保留；摘要可在下一次手动同步时重新生成。
    }
    await StorageService.saveSyncMetadata({
      ...current,
      status: 'conflict',
      lastError: error.message,
      conflict,
    });
    return 'conflict';
  }
  await StorageService.saveSyncMetadata({
    ...current,
    status: 'error',
    lastError: error instanceof Error ? error.message : fallback,
  });
  return 'error';
}

async function completeSync(hash: string, etag?: string): Promise<void> {
  await StorageService.saveSyncMetadata({
    status: 'synced',
    etag,
    lastSyncedHash: hash,
    lastSyncedAt: new Date().toISOString(),
  });
}

async function syncApplicationRecordsCsvSidecar(
  records: ApplicationRecord[],
  config: WebDAVConfig | null,
  force = false,
): Promise<void> {
  if (!config || (!config.enabled && !force)) return;
  await putRemoteApplicationRecordsCsv(config, serializeApplicationRecordsCsv(records));
}

async function writeRemoteBackup(
  document: BackupDocument,
  etag: string | undefined,
  create: boolean,
  config: WebDAVConfig,
): Promise<string> {
  if (!create && !etag) {
    throw new WebDAVError(
      'MISSING_ETAG',
      '远端服务未提供 ETag，不支持安全覆盖；请改用支持 ETag 的 WebDAV 服务',
    );
  }
  const { webdavConfig: _credentials, ...shared } = document;
  const result = await putRemoteDocument(
    config,
    serializeBackup({ ...shared, data: syncData(shared.data) }),
    create ? { type: 'create' } : { type: 'update', etag: etag as string },
  );
  let nextEtag = result.etag;
  if (!nextEtag) {
    const refreshed = await getRemoteDocument(config);
    nextEtag = refreshed.etag;
  }
  if (!nextEtag) {
    throw new WebDAVError(
      'MISSING_ETAG',
      '远端服务未提供 ETag，数据已上传但无法继续安全同步；请改用支持 ETag 的 WebDAV 服务',
    );
  }
  return nextEtag;
}

async function upload(
  data: BackupData,
  localHash: string,
  etag: string | undefined,
  create: boolean,
  config: WebDAVConfig,
  forceSidecarUpload = false,
): Promise<void> {
  const nextEtag = await writeRemoteBackup(createBackupDocument(data, extensionVersion()), etag, create, config);
  await syncApplicationRecordsCsvSidecar(data.applicationRecords ?? [], config, forceSidecarUpload);
  await completeSync(localHash, nextEtag);
}

async function clearLegacyCredentials(
  document: BackupDocument,
  etag: string | undefined,
  config: WebDAVConfig,
): Promise<string | undefined> {
  if (!document.data.llmConfig && !document.webdavConfig) return etag;
  // 在替换本机数据前按 ETag 清理旧凭据。若远端已变化，保留本机数据并提示冲突。
  return writeRemoteBackup(document, etag, false, config);
}

async function finishDownload(
  document: BackupDocument,
  remoteHash: string,
  etag: string | undefined,
  config: WebDAVConfig,
  manual: boolean,
): Promise<void> {
  const nextEtag = await clearLegacyCredentials(document, etag, config);
  await StorageService.applyRemoteBusinessData(document.data);
  const data = await StorageService.getBackupData();
  const hash = await sha256BusinessData(data);
  if (hash !== remoteHash) {
    await upload(data, hash, nextEtag, false, config, manual);
    return;
  }
  await syncApplicationRecordsCsvSidecar(data.applicationRecords ?? [], config, manual);
  await completeSync(hash, nextEtag);
}

export async function performSync(reason: string): Promise<SyncResultStatus> {
  const config = await StorageService.getWebDAVConfig();
  const isManualSync = reason === 'manual';
  if (!config) return 'disabled';
  if (!config.enabled && !isManualSync) return 'disabled';

  const previous = await StorageService.getSyncMetadata();
  await StorageService.saveSyncMetadata({ ...previous, status: 'syncing', lastError: undefined });

  try {
    const localData = await StorageService.getBackupData();
    const localHash = await sha256BusinessData(localData);
    const remote = await getRemoteDocument(config);

    let remoteDocument: BackupDocument | undefined;
    let remoteHash: string | undefined;
    if (remote.exists) {
      const parsed = parseAndValidateBackup(remote.json || '');
      if (!parsed.success) throw new Error(`远端备份无效：${parsed.error.message}`);
      remoteDocument = parsed.document;
      remoteHash = await sha256BusinessData(remoteDocument.data);
    }

    const baseHash = previous.lastSyncedHash;
    let action = decideSyncAction(baseHash, localHash, remoteHash, remote.exists);
    if (action === 'conflict' && baseHash && remoteDocument) {
      // 旧基线包含模型配置。只有业务数据和旧基线完整匹配时，才自动判定单边变化。
      if (baseHash === await legacyHash(localData)) action = 'download-remote';
      else if (baseHash === await legacyHash(remoteDocument.data)) action = 'upload-local';
    }
    if (action === 'create-remote') {
      await upload(localData, localHash, undefined, true, config, isManualSync);
    } else if (action === 'upload-local') {
      await upload(localData, localHash, remote.etag, false, config, isManualSync);
    } else if (action === 'no-change' && remoteDocument) {
      const etag = await clearLegacyCredentials(remoteDocument, remote.etag, config);
      await syncApplicationRecordsCsvSidecar(localData.applicationRecords ?? [], config, isManualSync);
      await completeSync(localHash, etag);
    } else if (action === 'download-remote' && remoteDocument && remoteHash) {
      await finishDownload(remoteDocument, remoteHash, remote.etag, config, isManualSync);
    } else if (remoteDocument) {
      await StorageService.saveSyncMetadata({
        ...previous,
        status: 'conflict',
        etag: remote.etag,
        lastError: '本地和远端数据均有变化，请选择保留版本',
        conflict: {
          local: createBackupSummary(createBackupDocument(syncData(localData), extensionVersion())),
          remote: createBackupSummary(remoteDocument),
        },
      });
      return 'conflict';
    } else {
      await StorageService.saveSyncMetadata({
        ...previous,
        status: 'conflict',
        etag: undefined,
        lastError: '远端文件已被删除，已停止自动重建；请选择上传本地数据或暂不处理',
        conflict: undefined,
      });
      return 'conflict';
    }
    return 'synced';
  } catch (error) {
    return await setError(error, '同步失败');
  }
}

export function enqueueSync(reason: string): void {
  syncQueue = syncQueue.then(() => performSync(reason), () => performSync(reason));
}

export function enqueueSyncAndWait(reason: string): Promise<SyncResultStatus> {
  const task = syncQueue.then(() => performSync(reason), () => performSync(reason));
  syncQueue = task;
  return task;
}

async function performForceUploadLocal(): Promise<SyncResultStatus> {
  const config = await StorageService.getWebDAVConfig();
  if (!config) return 'disabled';
  await StorageService.saveSyncMetadata({
    ...(await StorageService.getSyncMetadata()),
    status: 'syncing',
    lastError: undefined,
  });
  try {
    const [localData, remote] = await Promise.all([
      StorageService.getBackupData(),
      getRemoteDocument(config),
    ]);
    const localHash = await sha256BusinessData(localData);
    await upload(localData, localHash, remote.etag, !remote.exists, config, true);
    return 'synced';
  } catch (error) {
    return await setError(error, '上传失败');
  }
}

async function performForceDownloadRemote(): Promise<SyncResultStatus> {
  const config = await StorageService.getWebDAVConfig();
  if (!config) return 'disabled';
  await StorageService.saveSyncMetadata({
    ...(await StorageService.getSyncMetadata()),
    status: 'syncing',
    lastError: undefined,
  });
  try {
    const remote = await getRemoteDocument(config);
    if (!remote.exists) throw new Error('远端文件不存在，无法下载');
    const parsed = parseAndValidateBackup(remote.json || '');
    if (!parsed.success) throw new Error(`远端备份无效：${parsed.error.message}`);
    const remoteHash = await sha256BusinessData(parsed.document.data);
    await finishDownload(parsed.document, remoteHash, remote.etag, config, true);
    return 'synced';
  } catch (error) {
    return await setError(error, '下载失败');
  }
}

export async function resolveConflict(choice: 'local' | 'remote'): Promise<SyncResultStatus> {
  return choice === 'local' ? forceUploadLocal() : forceDownloadRemote();
}

export function forceUploadLocal(): Promise<SyncResultStatus> {
  const task = syncQueue.then(performForceUploadLocal, performForceUploadLocal);
  syncQueue = task;
  return task;
}

export function forceDownloadRemote(): Promise<SyncResultStatus> {
  const task = syncQueue.then(performForceDownloadRemote, performForceDownloadRemote);
  syncQueue = task;
  return task;
}
