import React, { useState, useEffect } from 'react';
import { MessageService } from '../shared/message';
import type { FillPreviewItem, FillResult, Message, MessageResponse, UserProfile } from '../shared/types';
import type { LLMConfig } from '../services/llm/types';
import { getResumeLibrary } from '../shared/resumes.ts';
import { StudyCheckInCard } from './StudyCheckInCard.tsx';

const APPLICATION_RECORDS_PAGE = 'src/application-records/index.html';
const SELECTED_RESUME_STORAGE_KEY = 'jobApplyMateSelectedResumeId';

interface TabMessageSession {
  ready?: boolean;
  frameIds?: number[];
  fillFrameIds?: number[];
  resumeFrameId?: number;
}

interface FillPreviewResponse {
  items: FillPreviewItem[];
  additions: string[];
  hasResumeInput: boolean;
  detectedCount?: number;
}

function getRuntimeUrl(path: string): string {
  return typeof chrome !== 'undefined' && chrome.runtime?.getURL
    ? chrome.runtime.getURL(path)
    : `/${path.replace(/^\//, '')}`;
}

export async function openApplicationRecordCreateWindow(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    throw new Error('没有可用的当前页面');
  }

  const draftResponse = await MessageService.sendMessage<{ draftId: string }>({
    type: 'CREATE_APPLICATION_RECORD_DRAFT',
    payload: { tabId: tab.id },
  });
  if (!draftResponse.success || !draftResponse.data?.draftId) {
    throw new Error(draftResponse.error || '无法创建投递记录草稿');
  }

  await chrome.windows.create({
    url: getRuntimeUrl(`${APPLICATION_RECORDS_PAGE}?draftId=${encodeURIComponent(draftResponse.data.draftId)}`),
    type: 'popup',
    width: 520,
    height: 760,
    focused: true,
  });
}

export async function openApplicationRecordOptions(): Promise<void> {
  await chrome.tabs.create({
    url: getRuntimeUrl('src/options/index.html?tab=application-records'),
  });
}

function App() {
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(typeof window !== 'undefined');
  const [filling, setFilling] = useState(false);
  const [aiScanning, setAiScanning] = useState(false);
  const [startingAIRegion, setStartingAIRegion] = useState(false);
  const [openingView, setOpeningView] = useState(false);
  const [openingApplicationCreate, setOpeningApplicationCreate] = useState(false);
  const [openingApplicationRecords, setOpeningApplicationRecords] = useState(false);
  const [detectedFields, setDetectedFields] = useState(0);
  const [undoing, setUndoing] = useState(false);
  const [selectedResumeId, setSelectedResumeId] = useState('none');
  const resumeLibrary = profile ? getResumeLibrary(profile) : [];
  const selectedResume = resumeLibrary.find(resume => resume.id === selectedResumeId);

  useEffect(() => {
    loadProfile();
    detectFields();
  }, []);

  const loadProfile = async () => {
    try {
      const response = await MessageService.sendMessage<UserProfile>({
        type: 'GET_USER_PROFILE'
      });

      if (response.success && response.data) {
        setProfile(response.data);
        const stored = await chrome.storage.local.get(SELECTED_RESUME_STORAGE_KEY);
        const savedId = stored[SELECTED_RESUME_STORAGE_KEY];
        setSelectedResumeId(
          typeof savedId === 'string'
            && getResumeLibrary(response.data).some(resume => resume.id === savedId)
            ? savedId
            : 'none',
        );
      }
    } catch (error) {
      console.error('Failed to load profile:', error);
    } finally {
      setLoading(false);
    }
  };

  const detectFields = async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab.id) return;

      const response = await sendMessageToActiveTab<{ count: number }>(tab.id, {
        type: 'DETECT_FIELDS'
      });

      if (response.success && response.data) {
        setDetectedFields(response.data.count);
      }
    } catch (error) {
      console.error('Failed to detect fields:', error);
    }
  };

  const handleFillForm = async () => {
    if (!profile) {
      alert('请先设置个人信息！');
      openOptions();
      return;
    }

    setFilling(true);

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab.id) {
        throw new Error('No active tab');
      }

      // 预览与正式填写共享一次页面握手和 frame 列表。
      const messageSession: TabMessageSession = {};
      const preview = await sendMessageToActiveTab<FillPreviewResponse>(tab.id, {
        type: 'PREVIEW_FILL',
        payload: { resumeId: selectedResume?.id || null },
      }, messageSession);
      if (!preview.success) throw new Error(preview.error || '无法生成填写预览');
      if (preview.data && (preview.data.items.length || preview.data.additions.length || preview.data.hasResumeInput)) {
        const lines = preview.data.items.slice(0, 12)
          .map(item => `${item.label}：${item.value}`);
        const remaining = preview.data.items.length - lines.length;
        const confirmed = window.confirm(
          (lines.length ? `当前可填写 ${preview.data.items.length} 项\n\n${lines.join('\n')}` : '')
          + (remaining > 0 ? `\n……另有 ${remaining} 项` : '')
          + (preview.data.additions.length ? `\n\n确认后还会尝试展开并填写\n${preview.data.additions.join('\n')}` : '')
          + (selectedResume && preview.data.hasResumeInput
            ? `\n\n将选择简历 ${selectedResume.fileName}，网站可能立即上传文件。` : '\n\n本次不自动选择附件。')
          + '\n\n确认填写吗？撤销会尝试恢复字段和移除本次新增的未修改行，无法撤回已上传的文件。'
        );
        if (!confirmed) return;
      }

      const response = await sendMessageToActiveTab<FillResult & { failedFrames: number }>(tab.id, {
        type: 'FILL_FORM',
        payload: {
          resumeId: selectedResume?.id || null,
        },
      }, messageSession);

      if (response.success && response.data) {
        const { filledCount, pendingCount, uploadedCount, uploadFailures, failedFrames } = response.data;
        alert([
          filledCount ? `已填写 ${filledCount} 项` : '没有新增填写项',
          uploadedCount && `已选择简历 ${uploadedCount} 处`,
          pendingCount && `${pendingCount} 项需核对`,
          uploadFailures && `${uploadFailures} 处简历选择失败`,
          failedFrames && `${failedFrames} 个页面区域未能填写`,
        ].filter(Boolean).join('，'));
      } else {
        alert('填充失败：' + (response.error || '未知错误'));
      }
    } catch (error) {
      console.error('Fill form error:', error);
      alert(error instanceof Error ? error.message : '填充表单时出错');
    } finally {
      setFilling(false);
    }
  };

  const handleAIScanFill = async () => {
    if (!profile) {
      alert('请先设置个人信息！');
      openOptions();
      return;
    }

    setAiScanning(true);
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab.id) {
        throw new Error('No active tab');
      }

      const session: TabMessageSession = {};
      if (selectedResume) {
        const preview = await sendMessageToActiveTab<FillPreviewResponse>(tab.id, {
          type: 'PREVIEW_FILL', payload: { resumeId: selectedResume.id },
        }, session);
        if (!preview.success) throw new Error(preview.error || '无法检查简历附件');
        if (preview.data?.hasResumeInput
          && !window.confirm(`将选择简历 ${selectedResume.fileName}，网站可能立即上传文件。确认开始 AI 填充吗？`)) return;
      }
      const response = await sendMessageToActiveTab(tab.id, {
        type: 'START_AI_PAGE_FILL',
        payload: { resumeId: selectedResume?.id || null },
      }, session);

      if (!response.success) {
        alert('AI 扫描填充失败：' + (response.error || '未知错误'));
        return;
      }

      window.close();
    } catch (error) {
      console.error('AI scan fill error:', error);
      alert('启动 AI 扫描填充时出错');
    } finally {
      setAiScanning(false);
    }
  };

  const handleUndoLastFill = async () => {
    setUndoing(true);
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab.id) throw new Error('没有可用的当前页面');
      const response = await sendMessageToActiveTab<{ count: number; remainingRows?: number; remainingFields?: number; remainingValidation?: number; recoveryUrl?: string; retainedRowReasons?: string[] }>(tab.id, { type: 'UNDO_LAST_FILL' });
      if (!response.success) throw new Error(response.error || '撤销失败');
      const data = response.data;
      const restored = data?.count ? '已恢复 ' + data.count + ' 个字段' : '没有可恢复的字段';
      const fields = data?.remainingFields ? '，还有 ' + data.remainingFields + ' 个字段未恢复' : '';
      const rows = data?.remainingRows ? '，还有 ' + data.remainingRows + ' 条新增经历' : '';
      const validation = data?.remainingValidation ? '，原空白项仍有 ' + data.remainingValidation + ' 条校验提示' : '';
      const reasons = data?.retainedRowReasons?.map(reason => '\n已保留' + reason).join('') || '';
      const summary = restored + fields + rows + validation + reasons;
      if (data?.recoveryUrl && tab.url === data.recoveryUrl) {
        const discard = confirm(summary + '。\n\n是否重新加载本页，恢复网站上次保存的简历？'
          + '所有未保存的手填内容也会丢失，网站自动暂存的内容可能保留。取消可留在当前页面。');
        if (discard) {
          const current = await chrome.tabs.get(tab.id);
          if (!current.active || current.url !== data.recoveryUrl) throw new Error('页面已切换，未重新加载');
          await chrome.tabs.reload(tab.id);
        }
      } else {
        alert(summary + (rows || fields || validation ? '，请在原页面核对。' : ''));
      }
    } catch (error) {
      alert(error instanceof Error ? error.message : '撤销失败');
    } finally {
      setUndoing(false);
    }
  };

  const openOptions = () => {
    chrome.runtime.openOptionsPage();
  };

  const handleOpenApplicationRecordCreate = async () => {
    setOpeningApplicationCreate(true);
    try {
      await openApplicationRecordCreateWindow();
      window.close();
    } catch (error) {
      alert(error instanceof Error ? error.message : '打开新建投递记录失败');
      setOpeningApplicationCreate(false);
    }
  };

  const handleOpenApplicationRecords = async () => {
    setOpeningApplicationRecords(true);
    try {
      await openApplicationRecordOptions();
      window.close();
    } catch (error) {
      alert(error instanceof Error ? error.message : '打开投递记录失败');
      setOpeningApplicationRecords(false);
    }
  };

  const handleStartAIRegionFill = async () => {
    if (!profile) {
      alert('请先设置个人信息！');
      openOptions();
      return;
    }

    setStartingAIRegion(true);
    try {
      const llmConfigResponse = await MessageService.sendMessage<LLMConfig>({
        type: 'GET_LLM_CONFIG',
      });
      if (!llmConfigResponse.success || !llmConfigResponse.data?.apiKey?.trim()) {
        throw new Error('请先在设置中配置 AI 服务');
      }
      if (!llmConfigResponse.data.model.trim()) {
        throw new Error('请先在设置中填写模型名称');
      }

      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab.id) throw new Error('没有可用的当前页面');

      const response = await sendMessageToActiveTab(tab.id, {
        type: 'START_AI_REGION_FILL',
      });
      if (!response.success) {
        throw new Error(response.error || '无法启动 AI 框选补填');
      }

      window.close();
    } catch (error) {
      alert(error instanceof Error ? error.message : '启动 AI 框选补填失败');
      setStartingAIRegion(false);
    }
  };

  const handleOpenSidePanel = async () => {
    setOpeningView(true);
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab.id) throw new Error('没有可用的当前页面');
      const response = await sendMessageToActiveTab<{ opened: boolean }>(tab.id, {
        type: 'OPEN_INFO_OVERLAY',
        payload: { resumeId: selectedResume?.id || null },
      });
      if (!response.success) throw new Error(response.error || '当前页面无法打开信息浮窗');
      window.close();
    } catch (error) {
      alert(error instanceof Error ? error.message : '打开资料窗口失败');
      setOpeningView(false);
    }
  };

  const handleResumeSelectionChange = async (value: string) => {
    setSelectedResumeId(value);
    await chrome.storage.local.set({ [SELECTED_RESUME_STORAGE_KEY]: value });
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab.id) return;
      await sendMessageToActiveTab(tab.id, {
        type: 'SET_INFO_OVERLAY_RESUME',
        payload: { resumeId: value === 'none' ? null : value },
      });
    } catch {
      // 受限页面没有 content script；选择仍已保存，下次打开普通网页会继续使用。
    }
  };

  const sendMessageToActiveTab = async <T,>(
    tabId: number,
    message: Message,
    session?: TabMessageSession,
  ): Promise<MessageResponse<T>> => {
    const activeSession = session || {};
    const ensurePageReady = async (): Promise<MessageResponse<{ ready: boolean }>> =>
      MessageService.sendMessage<{ ready: boolean }>({
        type: 'ENSURE_CONTENT_SCRIPT',
        payload: { tabId },
      });

    if (!activeSession.ready) {
      const readiness = await ensurePageReady();
      if (!readiness.success) {
        return { success: false, error: readiness.error || '当前页面未能准备就绪' };
      }
      activeSession.ready = true;
    }

    const frameAwareTypes = new Set(['DETECT_FIELDS', 'PREVIEW_FILL', 'FILL_FORM', 'START_AI_PAGE_FILL', 'UNDO_LAST_FILL']);
    const sendOnce = async (): Promise<MessageResponse<T>> => {
      if (!frameAwareTypes.has(message.type)) {
        return MessageService.sendMessageToTab<T>(tabId, message, { frameId: 0 });
      }

      if (!activeSession.frameIds) {
        const frames = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) || [];
        activeSession.frameIds = frames.length > 0
          ? [...new Set(frames.map(frame => frame.frameId))]
          : [0];
      }
      const frameIds = message.type === 'FILL_FORM' && activeSession.fillFrameIds?.length
        ? activeSession.fillFrameIds
        : activeSession.frameIds;
      // 所有 frame 共享一次操作的编号。弹窗重开后从页面读取最后一次实际产生改动的编号。
      let fillId = Date.now();
      if (message.type === 'UNDO_LAST_FILL' && frameIds.length > 1) {
        const states = await Promise.all(frameIds.map(frameId =>
          MessageService.sendMessageToTab<{ lastFillId: number }>(tabId, { type: 'PING_CONTENT' }, { frameId })));
        fillId = Math.max(0, ...states.map(state => state.data?.lastFillId || 0));
      }
      const frameMessage = (frameId: number): Message => {
        if (message.type === 'FILL_FORM' || message.type === 'START_AI_PAGE_FILL') {
          return { ...message, payload: { ...message.payload, fillId, allowResume: activeSession.resumeFrameId === frameId } };
        }
        if (message.type === 'UNDO_LAST_FILL' && frameIds.length > 1) {
          return { ...message, payload: { fillId } };
        }
        return message;
      };
      const frameResponses = await Promise.all(frameIds.map(async frameId => ({
        frameId,
        response: await MessageService.sendMessageToTab<any>(tabId, frameMessage(frameId), { frameId }),
      })));
      const successes = frameResponses.filter(item => item.response.success);
      if (successes.length === 0) return frameResponses[0]?.response as MessageResponse<T>;

      if (message.type === 'FILL_FORM') {
        const result = {
          filledCount: 0, pendingCount: 0, uploadedCount: 0, uploadFailures: 0,
          failedFrames: frameResponses.length - successes.length,
        };
        for (const { response } of successes) {
          if (!response.data) {
            result.failedFrames++;
            continue;
          }
          for (const key of ['filledCount', 'pendingCount', 'uploadedCount', 'uploadFailures'] as const) {
            result[key] += response.data[key] || 0;
          }
        }
        return { success: true, data: result as T };
      }
      if (message.type === 'DETECT_FIELDS' || message.type === 'UNDO_LAST_FILL') {
        const count = successes.reduce((total, item) => total + Number(item.response.data?.count || 0), 0);
        const remainingRows = successes.reduce((sum, item) => sum + (item.response.data?.remainingRows || 0), 0);
        const remainingFields = successes.reduce((sum, item) => sum + (item.response.data?.remainingFields || 0), 0);
        const recoveryUrl = successes.find(item => item.frameId === 0)?.response.data?.recoveryUrl;
        const remainingValidation = successes.reduce((sum, item) => sum + (item.response.data?.remainingValidation || 0), 0);
        const retainedRowReasons = successes.flatMap(item => item.response.data?.retainedRowReasons || []);
        return { success: true, data: { count, remainingRows, remainingFields, remainingValidation, recoveryUrl, retainedRowReasons } as T };
      }
      if (message.type === 'PREVIEW_FILL') {
        // 一个页面可能有多个 iframe，只有整页唯一可选的简历框才允许写入。
        const resumeCount = successes.reduce((total, item) => total + (item.response.data?.resumeInputCount || 0), 0);
        activeSession.resumeFrameId = resumeCount === 1
          ? successes.find(item => item.response.data?.hasResumeInput)?.frameId : undefined;
        activeSession.fillFrameIds = successes
          .filter(item => item.response.data?.detectedCount || item.response.data?.items?.length
            || item.response.data?.additions?.length || item.response.data?.hasResumeInput)
          .map(item => item.frameId);
        const items = successes.flatMap(item => item.response.data?.items || []);
        const additions = successes.flatMap(item => item.response.data?.additions || []);
        const detectedCount = successes.reduce(
          (total, item) => total + Number(item.response.data?.detectedCount || 0),
          0,
        );
        return { success: true, data: {
          items, detectedCount, additions, hasResumeInput: activeSession.resumeFrameId !== undefined,
        } as T };
      }
      return { success: true };
    };

    let response = await sendOnce();
    const isDisconnected = () => !response.success
      && /Receiving end does not exist|Could not establish connection/i.test(response.error || '');

    if (isDisconnected() && (message.type === 'PREVIEW_FILL' || message.type === 'DETECT_FIELDS')) {
      activeSession.ready = false;
      activeSession.frameIds = undefined;
      activeSession.fillFrameIds = undefined;
      activeSession.resumeFrameId = undefined;
      const reconnect = await ensurePageReady();
      if (reconnect.success) {
        activeSession.ready = true;
        response = await sendOnce();
      }
    }

    if (isDisconnected()) {
      return {
        success: false,
        error: '当前网页未能连接到插件。请刷新招聘页面后重试。',
      };
    }

    return response;
  };

  if (loading) {
    return (
      <div className="popup-shell">
        <div className="popup-loading">加载中...</div>
      </div>
    );
  }

  return (
    <div className="popup-shell">
      <header className="popup-header">
        <img
          className="popup-brand-mark"
          src={getRuntimeUrl('icons/icon128.png')}
          alt=""
          aria-hidden="true"
        />
        <div>
          <h1>OfferConsole</h1>
          <p>你的校招求职控制台</p>
        </div>
        <div className="popup-header-actions">
          <button
            type="button"
            className="header-action-button"
            onClick={() => void handleOpenApplicationRecordCreate()}
            disabled={openingApplicationCreate || openingApplicationRecords}
          >
            {openingApplicationCreate ? '打开中...' : '新建投递记录'}
          </button>
          <button
            type="button"
            className="header-action-button header-action-button-secondary"
            onClick={() => void handleOpenApplicationRecords()}
            disabled={openingApplicationCreate || openingApplicationRecords}
          >
            {openingApplicationRecords ? '打开中...' : '打开投递记录'}
          </button>
        </div>
      </header>

      <div className="popup-content">
        {profile ? (
          <div className="profile-section">
            <div className="profile-card">
              <div className="profile-card-heading">当前信息</div>
              <div className="profile-row">
                <span className="profile-label">姓名</span>
                <span className="profile-value">{profile.personal.name || '未设置'}</span>
              </div>
              <div className="profile-row">
                <span className="profile-label">邮箱</span>
                <span className="profile-value">{profile.personal.email || '未设置'}</span>
              </div>
              <div className="profile-row">
                <span className="profile-label">手机</span>
                <span className="profile-value">{profile.personal.phone || '未设置'}</span>
              </div>
            </div>

            <div className="stats-grid">
              <div className="stat-card">
                <div className="stat-value">{detectedFields}</div>
                <div className="stat-label">可填字段</div>
              </div>
              <div className="stat-card">
                <div className="stat-value">{profile.education.length}</div>
                <div className="stat-label">教育经历</div>
              </div>
              <div className="stat-card">
                <div className="stat-value">{profile.experience.length}</div>
                <div className="stat-label">工作经历</div>
              </div>
            </div>
          </div>
        ) : (
          <div className="popup-empty-state">
            <svg
              width="64"
              height="64"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
              <circle cx="12" cy="7" r="4"></circle>
            </svg>
            <p className="empty-title">尚未设置个人信息</p>
            <p className="empty-subtitle">完成资料设置后即可开始自动填充</p>
          </div>
        )}

        <div className="popup-actions">
          {profile && (
            <label className="resume-picker">
              <span>本次简历</span>
              <select
                value={selectedResumeId}
                onChange={event => void handleResumeSelectionChange(event.target.value)}
                aria-label="选择本次自动上传的简历"
              >
                <option value="none">不自动上传简历</option>
                {resumeLibrary.map(resume => (
                  <option key={resume.id} value={resume.id}>
                    {resume.category}｜{resume.fileName}
                  </option>
                ))}
              </select>
              <small>快速填充和 AI 扫描只会上传这里选择的文件</small>
            </label>
          )}
          <button
            onClick={() => void handleOpenSidePanel()}
            disabled={openingView}
            className="button button-secondary"
          >
            {openingView ? '正在打开浮窗...' : '打开信息浮窗'}
          </button>

          <div className="fill-button-pair">
            <button
              onClick={handleFillForm}
              disabled={!profile || filling || aiScanning || startingAIRegion}
              className="button button-primary"
            >
              {filling ? '填充中...' : '快速填充'}
            </button>

            <button
              onClick={handleAIScanFill}
              disabled={!profile || filling || aiScanning || startingAIRegion}
              className="button button-ai"
            >
              {aiScanning ? '扫描中...' : 'AI 扫描填充'}
            </button>
          </div>

          <button
            onClick={handleStartAIRegionFill}
            disabled={!profile || filling || startingAIRegion}
            className="button button-tonal"
          >
            {startingAIRegion ? '正在启动框选...' : 'AI 框选补填'}
          </button>

          <button
            onClick={() => void handleUndoLastFill()}
            disabled={undoing || filling || aiScanning}
            className="button button-secondary"
          >
            {undoing ? '正在撤销...' : '撤销上次填充'}
          </button>

          <button onClick={openOptions} className="button button-quiet">
            设置个人信息
          </button>

          <StudyCheckInCard />
        </div>

        {detectedFields === 0 && profile && (
          <div className="popup-hint">
            当前页面未检测到可填充的表单字段
          </div>
        )}
      </div>
    </div>
  );
}

export default App;
