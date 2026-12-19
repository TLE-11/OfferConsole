import type { Message, MessageResponse } from './types';

// 超时只结束等待，不重放可能已经写入页面的命令。
export async function withReplyDeadline<T>(pending: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export class MessageService {
  // 发送消息到 background
  static async sendMessage<T = any>(message: Message): Promise<MessageResponse<T>> {
    try {
      const pending = chrome.runtime.sendMessage(message);
      const response = message.type === 'ENSURE_CONTENT_SCRIPT'
        ? await withReplyDeadline(pending, 6000, '网页连接超时，请刷新招聘页后重试')
        : await pending;
      return response as MessageResponse<T>;
    } catch (error) {
      console.error('Failed to send message:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      };
    }
  }

  // 发送消息到指定 tab
  static async sendMessageToTab<T = any>(
    tabId: number,
    message: Message,
    options?: { frameId?: number },
  ): Promise<MessageResponse<T>> {
    try {
      const pending = chrome.tabs.sendMessage(tabId, message, options);
      const readOnly = ['DETECT_FIELDS', 'PREVIEW_FILL', 'PING_CONTENT'].includes(message.type);
      const writing = ['FILL_FORM', 'UNDO_LAST_FILL'].includes(message.type);
      const response = readOnly || writing
        ? await withReplyDeadline(pending, writing ? 45000 : 6000,
          writing ? '未收到执行结果，页面可能已更改，请先核对，避免重复操作' : '页面检测超时')
        : await pending;
      return response as MessageResponse<T>;
    } catch (error) {
      console.error('Failed to send message to tab:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      };
    }
  }

  // 监听消息
  static addListener(
    callback: (
      message: Message,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response: MessageResponse) => void
    ) => boolean | void
  ): void {
    chrome.runtime.onMessage.addListener(callback);
  }

  // 移除监听器
  static removeListener(
    callback: (
      message: Message,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response: MessageResponse) => void
    ) => boolean | void
  ): void {
    chrome.runtime.onMessage.removeListener(callback);
  }
}
